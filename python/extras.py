"""List the optional extras of an installed distribution and how many of their packages are installed.

Usage: <env>/bin/python -I extras.py <dist>

Reads the installed distribution's metadata: `Provides-Extra` names the extras, and every
`Requires-Dist` whose marker mentions `extra == "<name>"` counts toward that extra (`marimo[sql]`
and `marimo[sandbox]` are two requirements, a repeat of the same one is not). A requirement counts
as installed when its distribution can be found. Prints one JSON object on stdout:
  {"dist": "marimo", "version": "0.25.2",
   "extras": [{"name": "sql", "requires": ["duckdb", ...], "installed": 3, "total": 3}]}
A distribution that is not installed prints {"dist": ..., "error": "not_installed"} and exits 0.

The counts are approximate: only the `extra ==` part of a marker is read, so a requirement that
applies to another Python version or platform still counts. Names compare the PEP 503 way (case
and `-`/`_`/`.` alike). Standard library only, Python 3.10+. Exits 1 with a message on stderr for
an argument that is not a plain distribution name.
"""
import json
import re
import sys
from importlib import metadata

MIN_PYTHON = (3, 10)

NAME_RE = re.compile(r"^[A-Za-z0-9._-]+")
DIST_ARG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
EXTRA_RE = re.compile(r"""extra\s*==\s*["']([^"']+)["']""")


def normalize(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def find(name, search_path=None):
    """The installed distribution called `name`, or None."""
    try:
        if search_path is None:
            return metadata.distribution(name)
        return next(iter(metadata.Distribution.discover(name=name, path=search_path)), None)
    except (metadata.PackageNotFoundError, ValueError):
        return None


def extras_of(name, search_path=None):
    dist = find(name, search_path)
    if dist is None:
        return {"dist": name, "error": "not_installed"}
    declared = []
    for value in dist.metadata.get_all("Provides-Extra") or []:
        if value not in declared:
            declared.append(value)
    requires = {normalize(e): [] for e in declared}
    seen = set()
    for line in dist.requires or []:
        body, _, marker = line.partition(";")
        m = NAME_RE.match(body.strip())
        if not m:
            continue
        # `marimo[sql]` and `marimo[sandbox]` are two requirements; the same one twice (one per
        # Python version, say) is one.
        sub = re.match(r"\s*(\[[^\]]*\])", body.strip()[m.end():])
        key = normalize(m.group(0)) + (re.sub(r"\s+", "", sub.group(1)).lower() if sub else "")
        for extra in EXTRA_RE.findall(marker):
            names = requires.get(normalize(extra))
            if names is not None and (normalize(extra), key) not in seen:
                seen.add((normalize(extra), key))
                names.append(m.group(0))
    out = []
    for extra in declared:
        names = requires[normalize(extra)]
        out.append(
            {
                "name": extra,
                "requires": names,
                "installed": sum(1 for n in names if find(n, search_path) is not None),
                "total": len(names),
            }
        )
    return {"dist": name, "version": dist.version, "extras": out}


def main(argv):
    if sys.version_info < MIN_PYTHON:
        sys.stderr.write("Python %d.%d or newer is needed\n" % MIN_PYTHON)
        return 1
    if len(argv) != 1 or not DIST_ARG_RE.match(argv[0]):
        sys.stderr.write("Expected one distribution name, got: %s\n" % " ".join(argv))
        return 1
    json.dump(extras_of(argv[0]), sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
