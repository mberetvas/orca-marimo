"""Tests for python/extras.py. Stdlib only; each test builds fake *.dist-info folders.

Run: uv run --no-project --python 3.12 python -m unittest discover -s python/tests -v
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "extras.py")
sys.path.insert(0, os.path.join(HERE, ".."))

import extras as ex  # noqa: E402


class ExtrasTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = os.path.realpath(self._tmp.name)

    def dist(self, name, version, provides=(), requires=()):
        folder = os.path.join(self.dir, "%s-%s.dist-info" % (name.replace("-", "_"), version))
        os.makedirs(folder)
        lines = ["Metadata-Version: 2.1", "Name: " + name, "Version: " + version]
        lines += ["Provides-Extra: " + p for p in provides]
        lines += ["Requires-Dist: " + r for r in requires]
        with open(os.path.join(folder, "METADATA"), "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")

    def extras(self, dist):
        return ex.extras_of(dist, search_path=[self.dir])

    def test_counts_the_requirements_of_an_extra_and_how_many_are_installed(self):
        self.dist("app", "1.0", ["a"], ['os-sys; extra == "a"'])
        self.dist("os-sys", "2.0")
        self.assertEqual(
            self.extras("app"),
            {"dist": "app", "version": "1.0", "extras": [{"name": "a", "requires": ["os-sys"], "installed": 1, "total": 1}]},
        )

    def test_a_missing_requirement_is_not_counted_as_installed(self):
        self.dist("app", "1.0", ["a"], ['os-sys; extra == "a"', "plain-dep", "ghost>=1; extra == 'a'"])
        self.dist("os-sys", "2.0")
        out = self.extras("app")
        self.assertEqual(out["extras"], [{"name": "a", "requires": ["os-sys", "ghost"], "installed": 1, "total": 2}])

    def test_unknown_dist_is_not_installed(self):
        self.assertEqual(self.extras("nope"), {"dist": "nope", "error": "not_installed"})

    def test_names_match_case_and_separator_insensitively(self):
        self.dist("App", "1.0", ["my_extra"], ['Zope_Interface>=5; extra == "my-extra"'])
        self.dist("zope.interface", "6.0")
        out = self.extras("app")
        self.assertEqual(out["extras"], [{"name": "my_extra", "requires": ["Zope_Interface"], "installed": 1, "total": 1}])

    def test_an_extra_without_requirements_has_total_zero(self):
        self.dist("app", "1.0", ["empty"])
        self.assertEqual(self.extras("app")["extras"], [{"name": "empty", "requires": [], "installed": 0, "total": 0}])

    def test_other_marker_conditions_are_ignored_and_one_requirement_can_serve_two_extras(self):
        self.dist(
            "app",
            "1.0",
            ["a", "b"],
            ['x; python_version < "3" and extra == "a"', 'y; extra == "a" or extra == "b"', "x; extra == 'a'"],
        )
        self.dist("y", "1")
        out = self.extras("app")["extras"]
        self.assertEqual(out[0], {"name": "a", "requires": ["x", "y"], "installed": 1, "total": 2})
        self.assertEqual(out[1], {"name": "b", "requires": ["y"], "installed": 1, "total": 1})

    def test_the_requirement_name_stops_at_specifiers_and_extras(self):
        self.dist("app", "1.0", ["a"], ['pkg[sub]>=1.0; extra == "a"', 'other (>=2); extra == "a"'])
        self.assertEqual(self.extras("app")["extras"][0]["requires"], ["pkg", "other"])

    def test_two_requirements_on_the_same_dist_with_different_extras_count_twice(self):
        self.dist("app", "1.0", ["rec"], ['app[sql]; extra == "rec"', 'app[sandbox]; extra == "rec"', 'app[sql]>=2; extra == "rec"'])
        self.assertEqual(self.extras("app")["extras"][0]["total"], 2)

    def test_the_dist_is_matched_by_its_own_name_not_a_requirement_of_it(self):
        self.dist("app", "1.0", ["a"], ['app; extra == "a"'])
        self.assertEqual(self.extras("app")["extras"][0]["installed"], 1)


    def rec(self):
        return next(e for e in self.extras("app")["extras"] if e["name"] == "rec")

    def test_a_self_reference_needs_the_packages_of_its_extra(self):
        self.dist(
            "app",
            "1.0",
            ["rec", "sql", "sand_box"],
            [
                'app[sql]; extra == "rec"',
                'app[Sand.Box]; extra == "rec"',
                'duck; extra == "sql"',
                'uvx; extra == "sand-box"',
            ],
        )
        self.assertEqual(self.rec(), {"name": "rec", "requires": ["app", "app"], "installed": 0, "total": 2})
        self.dist("duck", "1")
        self.assertEqual(self.rec()["installed"], 1)
        self.dist("uvx", "1")
        self.assertEqual(self.rec()["installed"], 2)

    def test_the_extras_of_another_distribution_are_followed_recursively(self):
        self.dist("app", "1.0", ["rec"], ['pkg[x,y]; extra == "rec"'])
        self.dist("pkg", "1", ["x", "y"], ['mid[z]; extra == "x"', 'why; extra == "y"'])
        self.dist("why", "1")
        self.dist("mid", "1", ["z"], ['deep; extra == "z"'])
        self.assertEqual(self.rec()["installed"], 0)
        self.dist("deep", "1")
        self.assertEqual(self.rec()["installed"], 1)

    def test_a_cycle_of_extras_ends(self):
        self.dist("app", "1.0", ["rec"], ['a[x]; extra == "rec"'])
        self.dist("a", "1", ["x"], ['b[y]; extra == "x"'])
        self.dist("b", "1", ["y"], ['a[x]; extra == "y"', 'c; extra == "y"'])
        self.assertEqual(self.rec()["installed"], 0)
        self.dist("c", "1")
        self.assertEqual(self.rec()["installed"], 1)


class ExtrasScriptTest(unittest.TestCase):
    def run_script(self, *args):
        return subprocess.run([sys.executable, "-I", SCRIPT, *args], capture_output=True, text=True)

    def test_an_uninstalled_dist_prints_the_error_and_exits_0(self):
        r = self.run_script("definitely-not-installed-zz")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout), {"dist": "definitely-not-installed-zz", "error": "not_installed"})

    def test_a_missing_or_odd_argument_exits_1_with_a_message(self):
        for args in ([], ["a", "b"], ["-x"], ["a b"], ["a[x]"]):
            r = self.run_script(*args)
            self.assertEqual(r.returncode, 1, args)
            self.assertEqual(r.stdout, "")
            self.assertTrue(r.stderr.strip())


if __name__ == "__main__":
    unittest.main()
