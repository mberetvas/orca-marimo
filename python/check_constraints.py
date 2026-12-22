"""Say which installed packages would break if other packages moved to given versions.

Usage: <env>/bin/python -I check_constraints.py <name>==<version>...

`uv pip install` does not honour what the other installed packages require, so an upgrade can
quietly break one (marimo needs `pymdown-extensions<12`; installing 13.1 leaves it broken). For
every pair this reads the `Requires-Dist` lines of every installed distribution that name the
package, and tests the new version against their specifiers. Prints one JSON object on stdout:
  {"conflicts":    [{"package": "pymdown-extensions", "to": "13.1.2", "dependent": "marimo",
                     "requires": ">=10.21.2,<12", "violated": "<12"}],
   "unverifiable": [{"package": ..., "to": ..., "dependent": ..., "requires": ...}]}
`violated` is the part of `requires` the new version fails. `unverifiable` lists requirements this
script cannot evaluate (`===`, a URL reference, an odd marker or version). Names compare the PEP 503
way (case and `-`/`_`/`.` alike). A requirement with an `extra ==` marker is skipped: whether that
extra is installed is not recorded. Other markers (`python_version < "3.11"`, `sys_platform ==
"win32"`) are evaluated for the running interpreter: as versions when both sides read as versions, as
strings otherwise.

Standard library only, Python 3.10+. Exits 0 on success; exits 1 with a message on stderr for an
argument that is not `<name>==<version>`.
"""
import json
import os
import platform
import re
import sys
from importlib import metadata

MIN_PYTHON = (3, 10)

# --- versions (the same ordering as src/core/versions.ts) ---

PRE_RANK = {"a": 1, "alpha": 1, "b": 2, "beta": 2, "c": 3, "rc": 3, "pre": 3, "preview": 3}
DEV_ONLY = -1  # `1.0.dev1` sorts before `1.0a1`
RELEASE = 50
NO_POST = -1
NO_DEV = float("inf")
FINAL = (RELEASE, 0, NO_POST, NO_DEV)
# What may follow the release part (PEP 440, lenient about separators): a pre-release, a post release, a dev release.
SUFFIX_RE = re.compile(
    r"^(?:[._-]?(?P<pre>alpha|beta|preview|pre|rc|a|b|c)[._-]?(?P<pre_n>\d*))?"
    r"(?P<post>[._-]?(?:post|rev|r)[._-]?(?P<post_n>\d*)|-(?P<post_bare>\d+))?"
    r"(?P<dev>[._-]?dev[._-]?(?P<dev_n>\d*))?$"
)
LOCAL_RE = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")


def parse_version(text):
    """(epoch, release tuple, (pre rank, pre number, post, dev), local). Raises ValueError when unreadable.

    The third item orders the suffixes of one release; a missing number counts as 0.
    """
    text = text.strip().lower()
    if text.startswith("v"):
        text = text[1:]
    local = ""
    if "+" in text:
        text, local = text.split("+", 1)
    epoch = 0
    m = re.match(r"^(\d+)!", text)
    if m:
        epoch = int(m.group(1))
        text = text[m.end():]
    m = re.match(r"^\d+(?:\.\d+)*", text)
    if not m:
        raise ValueError("not a version: " + text)
    release = tuple(int(p) for p in m.group(0).split("."))
    suffix = text[m.end():]
    parts = SUFFIX_RE.match(suffix)
    if not parts or (local and not LOCAL_RE.match(local)):
        raise ValueError("not a version: " + text)
    post = int(parts.group("post_n") or parts.group("post_bare") or 0) if parts.group("post") else NO_POST
    dev = int(parts.group("dev_n") or 0) if parts.group("dev") else NO_DEV
    pre = (RELEASE, 0)
    if parts.group("pre"):
        pre = (PRE_RANK[parts.group("pre")], int(parts.group("pre_n") or 0))
    elif post == NO_POST and dev != NO_DEV:
        pre = (DEV_ONLY, 0)
    return epoch, release, pre + (post, dev), local


def pad(release, n):
    return release + (0,) * (n - len(release))


def compare(a, b):
    """-1, 0 or 1 for two parsed versions; the local part is not compared."""
    if a[0] != b[0]:
        return -1 if a[0] < b[0] else 1
    n = max(len(a[1]), len(b[1]))
    x, y = pad(a[1], n), pad(b[1], n)
    if x != y:
        return -1 if x < y else 1
    if a[2] != b[2]:
        return -1 if a[2] < b[2] else 1
    return 0


def is_pre(v):
    """A pre-release or a development release."""
    return v[2][0] < RELEASE or v[2][3] != NO_DEV


def is_post(v):
    return v[2][2] != NO_POST


def same_release(a, b):
    n = max(len(a[1]), len(b[1]))
    return a[0] == b[0] and pad(a[1], n) == pad(b[1], n)


SPEC_RE = re.compile(r"^(===|==|!=|<=|>=|~=|<|>)\s*(\S+)$")


def check_specifier(op, text, candidate):
    """True or False for one `op version` against the parsed candidate. Raises ValueError when unsupported."""
    if op == "===":
        raise ValueError("arbitrary equality")
    if text.endswith(".*"):
        if op not in ("==", "!="):
            raise ValueError("wildcard with " + op)
        base = parse_version(text[:-2])
        if base[2] != FINAL or base[3]:
            raise ValueError("wildcard after a suffix")
        n = len(base[1])
        match = candidate[0] == base[0] and pad(candidate[1], n)[:n] == base[1]
        return match if op == "==" else not match
    spec = parse_version(text)
    if op == "==":
        return compare(candidate, spec) == 0 and (not spec[3] or candidate[3] == spec[3])
    if op == "!=":
        return not (compare(candidate, spec) == 0 and (not spec[3] or candidate[3] == spec[3]))
    if op == "<=":
        return compare(candidate, spec) <= 0
    if op == ">=":
        return compare(candidate, spec) >= 0
    if op == "<":
        # `<2.0` does not admit `2.0rc1`, unless 2.0 itself is a pre-release.
        if is_pre(candidate) and same_release(candidate, spec) and not is_pre(spec):
            return False
        return compare(candidate, spec) < 0
    if op == ">":
        # `>2.0` does not admit `2.0.post1`, unless 2.0 itself is a post-release.
        if is_post(candidate) and same_release(candidate, spec) and not is_post(spec):
            return False
        return compare(candidate, spec) > 0
    if op == "~=":
        if len(spec[1]) < 2:
            raise ValueError("~= needs two release parts")
        prefix = spec[1][:-1]
        n = len(prefix)
        return (
            compare(candidate, spec) >= 0
            and candidate[0] == spec[0]
            and pad(candidate[1], n)[:n] == prefix
        )
    raise ValueError("unknown operator " + op)


def split_specifiers(requires):
    """['>=1', '<2'] from '>=1,<2'; raises ValueError for a piece that is not `op version`."""
    out = []
    for piece in requires.split(","):
        m = SPEC_RE.match(piece.strip())
        if not m:
            raise ValueError("bad specifier " + piece)
        out.append((m.group(1), m.group(2)))
    return out


def violated(requires, version):
    """The comma-joined specifiers of `requires` that `version` fails ('' when it satisfies them all)."""
    candidate = parse_version(version)
    failed = []
    for op, text in split_specifiers(requires):
        if not check_specifier(op, text, candidate):
            failed.append(op + text)
    return ",".join(failed)


# --- markers ---

TOKEN_RE = re.compile(
    r"""\s*(?:(?P<open>\()|(?P<close>\))|(?P<str>"[^"]*"|'[^']*')|(?P<op>===|==|!=|<=|>=|~=|<|>)|(?P<word>[A-Za-z_][A-Za-z0-9_.]*))"""
)


def implementation_version():
    """`sys.implementation.version` as PEP 508 writes it: `3.13.0`, `3.14.0rc1`."""
    info = sys.implementation.version
    version = "%d.%d.%d" % (info[0], info[1], info[2])
    if info.releaselevel != "final":
        version += info.releaselevel[0] + str(info.serial)
    return version


def marker_env():
    info = sys.version_info
    return {
        "python_version": "%d.%d" % (info[0], info[1]),
        "python_full_version": "%d.%d.%d" % (info[0], info[1], info[2]),
        "os_name": os.name,
        "sys_platform": sys.platform,
        "platform_machine": platform.machine(),
        "platform_system": platform.system(),
        "platform_release": platform.release(),
        "platform_version": platform.version(),
        "platform_python_implementation": platform.python_implementation(),
        "implementation_name": sys.implementation.name,
        "implementation_version": implementation_version(),
    }


def tokenize(text):
    tokens = []
    pos = 0
    text = text.rstrip()
    while pos < len(text):
        m = TOKEN_RE.match(text, pos)
        if not m or m.end() == pos:
            raise ValueError("bad marker near " + text[pos:pos + 12])
        pos = m.end()
        kind = m.lastgroup
        tokens.append((kind, m.group(kind)))
    return tokens


class MarkerParser:
    def __init__(self, tokens, env):
        self.tokens = tokens
        self.i = 0
        self.env = env

    def peek(self):
        return self.tokens[self.i] if self.i < len(self.tokens) else (None, None)

    def take(self):
        tok = self.peek()
        self.i += 1
        return tok

    def is_word(self, word):
        kind, value = self.peek()
        return kind == "word" and value == word

    def parse(self):
        value = self.parse_or(True)
        if self.i != len(self.tokens):
            raise ValueError("trailing marker tokens")
        return value

    # `live` is False on the right of an `and` / `or` the left side has already decided: that part is
    # still parsed, but not evaluated, so it cannot fail the marker.

    def parse_or(self, live):
        value = self.parse_and(live)
        while self.is_word("or"):
            self.take()
            right = self.parse_and(live and not value)
            value = value or right
        return value

    def parse_and(self, live):
        value = self.parse_atom(live)
        while self.is_word("and"):
            self.take()
            right = self.parse_atom(live and value)
            value = value and right
        return value

    def parse_atom(self, live):
        kind, _ = self.peek()
        if kind == "open":
            self.take()
            value = self.parse_or(live)
            if self.take()[0] != "close":
                raise ValueError("missing )")
            return value
        left = self.operand(live)
        kind, op = self.take()
        if kind == "word" and op == "not":
            kind, op = self.take()
            if not (kind == "word" and op == "in"):
                raise ValueError("expected in")
            op = "not in"
        elif kind == "word" and op == "in":
            pass
        elif kind != "op":
            raise ValueError("expected an operator")
        right = self.operand(live)
        return self.compare(left, op, right) if live else False

    def operand(self, live):
        kind, value = self.take()
        if kind == "str":
            return value[1:-1]
        if kind == "word":
            if live and value not in self.env:
                raise ValueError("unknown marker variable " + value)
            return self.env.get(value, "")
        raise ValueError("expected a value")

    def compare(self, left, op, right):
        """PEP 508: a version comparison when both sides read as versions, else Python's on strings."""
        if op == "in":
            return left in right
        if op == "not in":
            return left not in right
        if op == "===":
            return left == right
        if op == "~=":  # no string meaning: raises when either side is not a suitable version
            return check_specifier(op, right, parse_version(left))
        try:
            return check_specifier(op, right, parse_version(left))
        except ValueError:
            strings = {
                "==": left == right, "!=": left != right, "<": left < right,
                "<=": left <= right, ">": left > right, ">=": left >= right,
            }
            return strings[op]


def marker_applies(marker, env):
    """True when the marker holds for this interpreter. Raises ValueError for one that cannot be read."""
    return MarkerParser(tokenize(marker), env).parse()


# --- requirements ---

NAME_RE = re.compile(r"^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$")


def normalize(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def parse_requirement(line):
    """(name, requires, marker): `requires` is '' without a specifier; a URL reference gives '@ <url>'."""
    body, _, marker = line.partition(";")
    m = NAME_RE.match(body.strip())
    if not m:
        raise ValueError("unreadable requirement")
    rest = m.group(2).strip()
    if rest.startswith("@"):
        return m.group(1), "@ " + rest[1:].strip(), marker.strip()
    if rest.startswith("(") and rest.endswith(")"):
        rest = rest[1:-1]
    return m.group(1), re.sub(r"\s+", "", rest), marker.strip()


def dist_label(dist):
    """The folder name of a distribution (`broken-1.0`), for one whose METADATA cannot be read."""
    path = getattr(dist, "_path", None)
    name = getattr(path, "name", "") or "unknown"
    for suffix in (".dist-info", ".egg-info"):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name


def installed_requirements(search_path=None):
    """Yield (dependent name, requirement line) for every Requires-Dist of every installed distribution.

    A distribution whose metadata cannot be read (non-UTF-8, truncated) yields (label, None) once: the
    check goes on without it and reports it as unverifiable.
    """
    seen = set()
    for dist in metadata.distributions(path=search_path) if search_path is not None else metadata.distributions():
        try:
            name = dist.metadata["Name"]
            if not name:
                continue
            key = (normalize(name), dist.version)
            if key in seen:
                continue
            seen.add(key)
            lines = list(dist.requires or [])
        except Exception:  # noqa: BLE001 - any unreadable metadata skips this distribution only
            yield dist_label(dist), None
            continue
        for line in lines:
            yield name, line


def check(pairs, search_path=None):
    """Conflicts and unverifiable requirements for [(name, version)] against what is installed."""
    wanted = {}
    for name, version in pairs:
        wanted.setdefault(normalize(name), []).append((name, version))
    env = marker_env()
    conflicts = []
    unverifiable = []
    for dependent, line in installed_requirements(search_path):
        if line is None:
            unverifiable.append(
                {"package": "", "to": "", "dependent": dependent, "requires": "", "reason": "its metadata is unreadable"}
            )
            continue
        try:
            req_name, requires, marker = parse_requirement(line)
        except ValueError:
            continue
        targets = wanted.get(normalize(req_name))
        if not targets or normalize(dependent) == normalize(req_name):
            continue
        if requires == "" or re.search(r"\bextra\b", marker):
            continue  # no version constraint at all, or only for an extra that may not be installed
        applies = True
        if marker:
            try:
                applies = marker_applies(marker, env)
            except ValueError:
                applies = None  # a marker this script cannot read: say so rather than guess
        if applies is False:
            continue
        for package, version in targets:
            entry = {"package": package, "to": version, "dependent": dependent, "requires": requires}
            if applies is None or requires.startswith("@"):
                unverifiable.append(entry)
                continue
            try:
                failed = violated(requires, version)
            except ValueError:
                unverifiable.append(entry)
                continue
            if failed:
                entry["violated"] = failed
                conflicts.append(entry)
    return {"conflicts": conflicts, "unverifiable": unverifiable}


def parse_pair(arg):
    name, sep, version = arg.partition("==")
    if (
        not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", name)
        or not sep
        or not re.match(r"^[A-Za-z0-9][A-Za-z0-9.+!_-]*$", version)
    ):
        raise ValueError(arg)
    return name, version


def main(argv):
    if sys.version_info < MIN_PYTHON:
        sys.stderr.write("Python %d.%d or newer is needed\n" % MIN_PYTHON)
        return 1
    try:
        pairs = [parse_pair(a) for a in argv]
    except ValueError as err:
        sys.stderr.write("Expected <name>==<version>, got: %s\n" % err)
        return 1
    json.dump(check(pairs), sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
