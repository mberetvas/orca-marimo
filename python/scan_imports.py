"""Find the third-party imports of marimo notebooks that the running Python cannot import.

Usage: <env>/bin/python -I scan_imports.py <notebook>...

A missing module under a missing package (`dlt.sources` under `dlt`) folds into it, imported or
not, since one install covers both. Namespace packages (`google.cloud`, `azure.mgmt`, ...) are the exception:
no one install covers a namespace, so `from google.cloud import bigquery` is reported as
`google.cloud.bigquery`, and a namespace is never a fold target. Prints one JSON object on stdout:
  {"python": "3.12.1",
   "missing": [{"module": "dlt", "top": "dlt",
                "locations": [{"file": "/abs/nb.py", "line": 10}], "optional": false}]}
Imports beside the notebook are local code: `<name>.py`, or a folder `<name>/` that holds something
importable. Imports in a `try` that catches an import error, or under `if TYPE_CHECKING:`, are
guarded; a module imported only that way is `optional`.

Nothing else reaches stdout: finding a submodule imports its parent package, so whatever that
prints goes to stderr.

Standard library only, and no syntax newer than Python 3.8, so the version check below can run
under an old interpreter. Exits non-zero with a message on the last line of stderr when it cannot
scan (old Python, unreadable file, syntax error).
"""
import ast
import importlib.machinery
import json
import os
import sys

MIN_PYTHON = (3, 10)  # sys.stdlib_module_names exists from 3.10
OPTIONAL_ERRORS = ("ImportError", "ModuleNotFoundError")
# How far to look for code inside a sibling folder, which may be a large data folder.
LOCAL_DEPTH = 3  # folder levels below the sibling folder
LOCAL_ENTRIES = 10000  # directory entries read per sibling folder
# Namespace packages: many unrelated distributions share them, so the imported name is the module.
NAMESPACES = frozenset(
    ("google", "google.cloud", "azure", "azure.mgmt")
    # The Azure groups src/core/aliases.ts knows: `azure.storage.blob` is its own package.
    + ("azure.ai", "azure.data", "azure.keyvault", "azure.monitor", "azure.search", "azure.storage")
)


def fail(message):
    sys.stderr.write(message + "\n")
    sys.exit(1)


def catches_import_error(handler):
    """A bare `except`, or one naming ImportError or ModuleNotFoundError (alone or in a tuple)."""
    if handler.type is None:
        return True
    names = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
    return any(isinstance(n, ast.Name) and n.id in OPTIONAL_ERRORS for n in names)


def is_type_checking(test, typing_names):
    """`TYPE_CHECKING`, or `typing.TYPE_CHECKING` under any name `typing` was imported as."""
    if isinstance(test, ast.Name):
        return test.id == "TYPE_CHECKING"
    return (
        isinstance(test, ast.Attribute)
        and test.attr == "TYPE_CHECKING"
        and isinstance(test.value, ast.Name)
        and test.value.id in typing_names
    )


def collect(tree):
    """Yield (module, line, guarded) for every absolute import in the tree.

    `guarded` is true when the import sits in the body of a `try` with a handler that catches an
    import error, or of an `if TYPE_CHECKING:`, which does not run. A handler, `else` or `finally`
    block is not guarded by its statement.
    """
    try_types = tuple(t for t in (getattr(ast, "Try", None), getattr(ast, "TryStar", None)) if t)
    typing_names = {"typing"}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            typing_names.update(a.asname for a in node.names if a.name == "typing" and a.asname)
    stack = [(tree, False)]
    while stack:
        node, guarded = stack.pop()
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name, node.lineno, guarded
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module in NAMESPACES:
                for alias in node.names:
                    # `from google.cloud import bigquery` needs `google.cloud.bigquery`, not `google.cloud`.
                    name = node.module if alias.name == "*" else node.module + "." + alias.name
                    yield name, node.lineno, guarded
            elif node.level == 0 and node.module:
                yield node.module, node.lineno, guarded
        elif isinstance(node, try_types):
            catches = any(catches_import_error(h) for h in node.handlers)
            for child in node.body:
                stack.append((child, guarded or catches))
            for child in node.handlers + node.orelse + node.finalbody:
                stack.append((child, guarded))
        elif isinstance(node, ast.If) and is_type_checking(node.test, typing_names):
            for child in node.body:
                stack.append((child, True))
            for child in node.orelse:
                stack.append((child, guarded))
        else:
            for child in ast.iter_child_nodes(node):
                stack.append((child, guarded))


def holds_code(folder):
    """True when a module file is in `folder`, or in a subfolder an import could reach.

    Breadth first, so shallow code is found before the limits matter. A folder where the limits are
    reached with nothing found does not count.
    """
    suffixes = tuple(importlib.machinery.all_suffixes())
    budget = LOCAL_ENTRIES
    level = [folder]
    for _ in range(LOCAL_DEPTH + 1):
        below = []
        for current in level:
            try:
                with os.scandir(current) as entries:
                    for entry in entries:
                        if budget <= 0:
                            return False
                        budget -= 1
                        if entry.name.endswith(suffixes) and entry.is_file():
                            return True
                        # `.venv`, `my-data` and `__pycache__` are not packages one can import.
                        if entry.name.isidentifier() and entry.name != "__pycache__" and entry.is_dir():
                            below.append(entry.path)
            except OSError:
                continue
        level = below
    return False


def is_local(directory, top):
    return os.path.isfile(os.path.join(directory, top + ".py")) or holds_code(
        os.path.join(directory, top)
    )


def importable(module):
    import importlib.util

    try:
        return importlib.util.find_spec(module) is not None
    except (Exception, SystemExit):  # a parent package that fails to import counts as missing
        return False


def scan(paths):
    found = {}  # module -> {"locations": [...], "guarded": [...]}
    order = []
    for given in paths:
        path = os.path.abspath(given)
        try:
            with open(path, "rb") as f:
                source = f.read()
            tree = ast.parse(source, filename=path)
        except SyntaxError as e:
            fail("%s:%s: SyntaxError: %s" % (path, e.lineno or 0, e.msg))
        except (OSError, ValueError) as e:  # ValueError: null bytes in the source
            fail("%s: cannot read: %s" % (path, e))
        directory = os.path.dirname(path)
        for module, line, guarded in sorted(collect(tree), key=lambda item: item[1]):
            top = module.split(".")[0]
            if top in sys.stdlib_module_names or is_local(directory, top):
                continue
            if module not in found:
                found[module] = {"locations": [], "guarded": []}
                order.append(module)
            entry = found[module]
            location = {"file": path, "line": line}
            if location not in entry["locations"]:
                entry["locations"].append(location)
                entry["guarded"].append(guarded)

    absent = [m for m in order if not importable(m)]

    # `from dlt.sources import x` needs `dlt`, so a missing module under a missing package folds
    # into it (the shortest prefix that cannot be imported, never a namespace).
    def parent_of(module):
        parts = module.split(".")
        for n in range(1, len(parts)):
            prefix = ".".join(parts[:n])
            if prefix not in NAMESPACES and not importable(prefix):
                return prefix
        return module

    files = {os.path.abspath(p): i for i, p in enumerate(paths)}
    merged = {}
    for module in absent:
        entry = merged.setdefault(parent_of(module), {"locations": [], "guarded": []})
        for location, guarded in zip(found[module]["locations"], found[module]["guarded"]):
            # Two submodules imported by one statement fold into one location.
            if location in entry["locations"]:
                i = entry["locations"].index(location)
                entry["guarded"][i] = entry["guarded"][i] and guarded
            else:
                entry["locations"].append(location)
                entry["guarded"].append(guarded)

    missing = []
    for module, entry in merged.items():
        pairs = sorted(
            zip(entry["locations"], entry["guarded"]),
            key=lambda pair: (files.get(pair[0]["file"], 0), pair[0]["line"]),
        )
        missing.append(
            {
                "module": module,
                "top": module.split(".")[0],
                "locations": [loc for loc, _ in pairs],
                "optional": all(guarded for _, guarded in pairs),
            }
        )
    return missing


def claim_stdout():
    """A private stream on the real stdout; from here on file descriptor 1 is stderr.

    Works below `sys.stdout`, so it also catches C-level writes, child processes and exit hooks.
    """
    sys.stdout.flush()
    out = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)
    return out


def main(argv):
    if tuple(sys.version_info[:2]) < MIN_PYTHON:
        fail(
            "This env's Python is %d.%d; the scan needs Python 3.10 or newer"
            % tuple(sys.version_info[:2])
        )
    if not argv:
        fail("usage: scan_imports.py <notebook>...")
    with claim_stdout() as out:
        missing = scan(argv)
        version = "%d.%d.%d" % tuple(sys.version_info[:3])
        out.write(json.dumps({"python": version, "missing": missing}) + "\n")


if __name__ == "__main__":
    main(sys.argv[1:])
