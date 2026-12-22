"""List the optional extras of an installed distribution and how many of their packages are installed.

Usage: <env>/bin/python -I extras.py <dist>

Reads the installed distribution's metadata: `Provides-Extra` names the extras, and every
`Requires-Dist` whose marker mentions `extra == "<name>"` counts toward that extra (`marimo[sql]`
and `marimo[sandbox]` are two requirements, a repeat of the same one is not). A requirement counts
as installed when its distribution can be found; one that names extras (`marimo[sql]`) also needs
everything those extras require, followed through further extras. Prints one JSON object on stdout:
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
SUBS_RE = re.compile(r"^\s*\[([^\]]*)\]")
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


def requirements_of(dist):
    """Yield (name, sub-extras, extras that pull it in) for every Requires-Dist line of `dist`."""
    for line in dist.requires or []:
        body, _, marker = line.partition(";")
        body = body.strip()
        m = NAME_RE.match(body)
        if not m:
            continue
        sub = SUBS_RE.match(body[m.end():])
        subs = sorted({normalize(s.strip()) for s in sub.group(1).split(",") if s.strip()}) if sub else []
        yield m.group(0), subs, [normalize(e) for e in EXTRA_RE.findall(marker)]


def installed(name, subs, search_path=None):
    """True when `name` is installed and so is everything its extras `subs` require, recursively.

    Bare requirements of a distribution are not followed. A (distribution, extra) pair is read
    once, so a cycle of extras ends.
    """
    pending = [(name, subs)]
    visited = set()
    while pending:
        name, subs = pending.pop()
        dist = find(name, search_path)
        if dist is None:
            return False
        wanted = {(normalize(name), extra) for extra in subs} - visited
        if not wanted:
            continue
        visited |= wanted
        extras = {extra for _, extra in wanted}
        pending += [(dep, dep_subs) for dep, dep_subs, under in requirements_of(dist) if extras.intersection(under)]
    return True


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
    for dep, subs, under in requirements_of(dist):
        # `marimo[sql]` and `marimo[sandbox]` are two requirements; the same one twice (one per
        # Python version, say) is one.
        key = (normalize(dep), tuple(subs))
        for extra in under:
            if extra in requires and (extra, key) not in seen:
                seen.add((extra, key))
                requires[extra].append((dep, subs))
    out = []
    for extra in declared:
        deps = requires[normalize(extra)]
        out.append(
            {
                "name": extra,
                "requires": [dep for dep, _ in deps],
                "installed": sum(1 for dep, subs in deps if installed(dep, subs, search_path)),
                "total": len(deps),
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
