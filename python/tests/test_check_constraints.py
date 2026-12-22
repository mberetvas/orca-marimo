"""Tests for python/check_constraints.py. Stdlib only; each test builds fake *.dist-info folders.

Run: uv run --no-project --python 3.12 python -m unittest discover -s python/tests -v
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "check_constraints.py")
sys.path.insert(0, os.path.join(HERE, ".."))

import check_constraints as cc  # noqa: E402


class CheckConstraintsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = os.path.realpath(self._tmp.name)

    def dist(self, name, version, *requires):
        folder = os.path.join(self.dir, "%s-%s.dist-info" % (name.replace("-", "_"), version))
        os.makedirs(folder)
        lines = ["Metadata-Version: 2.1", "Name: " + name, "Version: " + version]
        lines += ["Requires-Dist: " + r for r in requires]
        with open(os.path.join(folder, "METADATA"), "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")

    def check(self, *pairs):
        return cc.check([p.split("==") for p in pairs], search_path=[self.dir])

    def conflict(self, result, dependent):
        found = [c for c in result["conflicts"] if c["dependent"] == dependent]
        self.assertEqual(len(found), 1, result)
        return found[0]

    # --- the real case ---

    def test_marimo_pins_pymdown_below_12(self):
        self.dist("marimo", "0.26.0", "pymdown-extensions>=10.21.2,<12")
        self.dist("pymdown-extensions", "11.0.2")
        out = self.check("pymdown-extensions==13.1.2")
        self.assertEqual(
            out,
            {
                "conflicts": [
                    {
                        "package": "pymdown-extensions",
                        "to": "13.1.2",
                        "dependent": "marimo",
                        "requires": ">=10.21.2,<12",
                        "violated": "<12",
                    }
                ],
                "unverifiable": [],
            },
        )

    def test_a_version_that_fits_is_no_conflict(self):
        self.dist("marimo", "0.26.0", "pymdown-extensions>=10.21.2,<12")
        self.assertEqual(self.check("pymdown-extensions==11.5"), {"conflicts": [], "unverifiable": []})

    def test_no_installed_requirement_on_the_package_is_no_conflict(self):
        self.dist("marimo", "0.26.0", "polars>=1")
        self.assertEqual(self.check("numpy==2.0"), {"conflicts": [], "unverifiable": []})

    # --- names ---

    def test_names_compare_case_and_separator_insensitively(self):
        self.dist("app", "1.0", "Zope_Interface<6")
        out = self.check("zope.interface==6.0")
        self.assertEqual(self.conflict(out, "app")["requires"], "<6")

    def test_requirement_without_a_specifier_is_no_constraint(self):
        self.dist("app", "1.0", "numpy", "numpy[extra]")
        self.assertEqual(self.check("numpy==99"), {"conflicts": [], "unverifiable": []})

    def test_a_package_does_not_conflict_with_itself(self):
        self.dist("numpy", "1.0", "numpy<2")
        self.assertEqual(self.check("numpy==3"), {"conflicts": [], "unverifiable": []})

    def test_old_style_parenthesised_specifiers_and_extras(self):
        self.dist("app", "1.0", "numpy[extra] (>=1.0, <2.0)")
        self.assertEqual(self.conflict(self.check("numpy==2.0"), "app")["requires"], ">=1.0,<2.0")

    def test_several_pairs_and_several_dependents(self):
        self.dist("a", "1", "x<2")
        self.dist("b", "1", "x>=1", "y==1.0")
        out = self.check("x==2.0", "y==1.1")
        self.assertEqual(sorted((c["dependent"], c["package"]) for c in out["conflicts"]), [("a", "x"), ("b", "y")])

    # --- operators ---

    def violates(self, requires, version):
        return cc.violated(requires, version) != ""

    def test_each_operator(self):
        cases = [
            ("==1.0", "1.0", False),
            ("==1.0", "1.0.0", False),
            ("==1.0", "1.1", True),
            ("!=1.0", "1.0", True),
            ("!=1.0", "1.1", False),
            ("<2", "1.9", False),
            ("<2", "2", True),
            ("<2", "2.0.1", True),
            ("<=2", "2.0", False),
            ("<=2", "2.1", True),
            (">1", "1.0.1", False),
            (">1", "1", True),
            (">=1.5", "1.5", False),
            (">=1.5", "1.4.9", True),
            ("~=1.4.2", "1.4.9", False),
            ("~=1.4.2", "1.5.0", True),
            ("~=1.4.2", "1.4.1", True),
            ("~=1.4", "1.9", False),
            ("~=1.4", "2.0", True),
            ("==1.5.*", "1.5.7", False),
            ("==1.5.*", "1.6", True),
            ("!=1.5.*", "1.5.7", True),
            ("!=1.5.*", "1.6", False),
            (">=1,<2", "2.0", True),
            (">=1,<2", "1.5", False),
            (">=1.10", "1.9", True),
            (">=1.10", "1.10", False),
        ]
        for requires, version, broken in cases:
            self.assertEqual(self.violates(requires, version), broken, "%s vs %s" % (requires, version))

    def test_violated_names_only_the_failing_specifiers(self):
        self.assertEqual(cc.violated(">=10.21.2,<12", "13.1.2"), "<12")
        self.assertEqual(cc.violated(">=10,<12", "9"), ">=10")
        self.assertEqual(cc.violated(">=10,<12", "9").count(","), 0)

    def test_prerelease_sorts_before_its_release(self):
        self.assertTrue(self.violates(">=1.0", "1.0rc1"))
        self.assertFalse(self.violates("<1.0", "0.9"))
        self.assertTrue(self.violates("<=1.0rc1", "1.0"))
        self.assertFalse(self.violates(">=1.0rc1", "1.0"))
        self.assertFalse(self.violates(">=1.0rc1", "1.0rc2"))
        self.assertTrue(self.violates(">=1.0rc2", "1.0rc1"))
        self.assertTrue(self.violates(">=1.0", "1.0.dev3"))

    def test_less_than_excludes_a_prerelease_of_the_bound(self):
        self.assertTrue(self.violates("<2.0", "2.0rc1"))
        self.assertFalse(self.violates("<2.0rc2", "2.0rc1"))

    def test_greater_than_excludes_a_post_release_of_the_bound(self):
        self.assertTrue(self.violates(">2.0", "2.0.post1"))
        self.assertFalse(self.violates(">2.0", "2.0.1"))

    def test_pre_post_and_dev_segments_order_as_pep_440(self):
        ordered = [
            "1.0.dev1", "1.0a1.dev1", "1.0a1", "1.0a1.post1", "1.0rc1", "1.0",
            "1.0.post1.dev1", "1.0.post1", "1.0.post2",
        ]
        for low, high in zip(ordered, ordered[1:]):
            a, b = cc.parse_version(low), cc.parse_version(high)
            self.assertEqual((cc.compare(a, b), cc.compare(b, a)), (-1, 1), "%s < %s" % (low, high))

    def test_implicit_numbers_and_lenient_spellings(self):
        for a, b in [
            ("1.0.post", "1.0.post0"), ("1.0-1", "1.0.post1"), ("1.0_rev_2", "1.0.post2"), ("1.0r3", "1.0.post3"),
            ("1.0.dev", "1.0.dev0"), ("1.0-alpha", "1.0a0"), ("1.0.preview-2", "1.0rc2"), ("v1.0c1", "1.0rc1"),
        ]:
            self.assertEqual(cc.compare(cc.parse_version(a), cc.parse_version(b)), 0, "%s == %s" % (a, b))

    def test_post_and_dev_numbers_count_in_specifiers(self):
        for requires, version, broken in [
            (">=1.0.post2", "1.0.post1", True),
            ("==1.0.post1", "1.0.post2", True),
            ("!=1.0.post1", "1.0.post2", False),
            (">=1.0a1", "1.0a1.dev5", True),
            (">1.0.post1", "1.0.post2", False),
            ("<1.0.post2", "1.0.post1", False),
            ("<1.0", "1.0.dev1", True),
            (">1.0a1", "1.0a1.post1", True),
            ("~=1.4.post2", "1.4.post1", True),
            ("~=1.4.post2", "1.5", False),
            ("==1.0.*", "1.0.post2.dev1", False),
            ("==1.0.post1", "1.0.post1+cu121", False),
        ]:
            self.assertEqual(self.violates(requires, version), broken, "%s vs %s" % (requires, version))

    def test_a_wildcard_after_a_suffix_is_refused(self):
        for requires in ("==1.0a1.*", "!=1.0.post1.*"):
            with self.assertRaises(ValueError):
                cc.violated(requires, "1.0")

    def test_local_version_does_not_break_a_plain_equality(self):
        self.assertFalse(self.violates("==1.0", "1.0+cu121"))
        self.assertFalse(self.violates(">=1.0", "1.0+cu121"))

    def test_epoch_beats_release(self):
        self.assertFalse(self.violates(">=2.0", "1!1.0"))
        self.assertTrue(self.violates("<2.0", "1!1.0"))

    # --- unverifiable ---

    def test_arbitrary_equality_is_unverifiable(self):
        self.dist("app", "1.0", "x===1.0")
        out = self.check("x==1.0")
        self.assertEqual(out["conflicts"], [])
        self.assertEqual(
            out["unverifiable"], [{"package": "x", "to": "1.0", "dependent": "app", "requires": "===1.0"}]
        )

    def test_url_reference_is_unverifiable(self):
        self.dist("app", "1.0", "x @ https://example.com/x-1.0.whl")
        out = self.check("x==1.0")
        self.assertEqual(out["unverifiable"][0]["requires"], "@ https://example.com/x-1.0.whl")
        self.assertEqual(out["conflicts"], [])

    def test_unreadable_specifier_is_unverifiable(self):
        self.dist("app", "1.0", "x>=1.0.weird.thing.")
        out = self.check("x==1.0")
        self.assertEqual(out["conflicts"], [])
        self.assertEqual(len(out["unverifiable"]), 1)

    def test_a_new_version_that_is_not_a_version_is_unverifiable_not_a_crash(self):
        self.dist("app", "1.0", "x>=1.0")
        out = self.check("x==abc")
        self.assertEqual(out["conflicts"], [])
        self.assertEqual(len(out["unverifiable"]), 1)

    # --- markers ---

    def test_extra_marker_is_skipped(self):
        self.dist("app", "1.0", 'x<1; extra == "fast"', "x<1 ; extra=='slow' and python_version>'3'")
        self.assertEqual(self.check("x==5"), {"conflicts": [], "unverifiable": []})

    def test_marker_that_does_not_apply_is_skipped(self):
        self.dist("app", "1.0", 'x<1; python_version < "3.0"', 'x<1; sys_platform == "plan9"')
        self.assertEqual(self.check("x==5"), {"conflicts": [], "unverifiable": []})

    def test_marker_that_applies_counts(self):
        self.dist("app", "1.0", 'x<1; python_version >= "3.8" and sys_platform != "plan9"')
        self.assertEqual(self.conflict(self.check("x==5"), "app")["violated"], "<1")

    def test_marker_with_or_and_parentheses(self):
        self.dist("app", "1.0", 'x<1; (sys_platform == "plan9" or python_version >= "3.8") and os_name != "zzz"')
        self.assertEqual(len(self.check("x==5")["conflicts"]), 1)

    def test_python_version_compares_numerically(self):
        self.dist("app", "1.0", 'x<1; python_version < "3.9"', 'y<1; python_version >= "3.10"')
        out = self.check("x==5", "y==5")
        self.assertEqual([c["package"] for c in out["conflicts"]], ["y"])

    def test_unreadable_marker_is_unverifiable(self):
        self.dist("app", "1.0", 'x<1; weird_variable == "a"')
        out = self.check("x==5")
        self.assertEqual(out["conflicts"], [])
        self.assertEqual(len(out["unverifiable"]), 1)

    def test_tilde_equal_marker_on_a_one_part_version_is_evaluated_not_unverifiable(self):
        # `python_version < "3"` is False for any Python 3; it must not trip over `~=` on "3".
        self.dist("app", "1.0", 'x<1; python_version < "3"', 'y<1; python_version >= "3"')
        out = self.check("x==5", "y==5")
        self.assertEqual(out["unverifiable"], [])
        self.assertEqual([c["package"] for c in out["conflicts"]], ["y"])

    def test_tilde_equal_in_a_marker_still_works(self):
        self.dist("app", "1.0", 'x<1; python_version ~= "3.1"')
        out = self.check("x==5")
        self.assertEqual((len(out["conflicts"]), out["unverifiable"]), (1, []))

    def applies(self, marker, **env):
        return cc.marker_applies(marker, dict(cc.marker_env(), **env))

    def test_version_valued_markers_compare_as_versions(self):
        self.assertTrue(self.applies('platform_release >= "20.0"', platform_release="100.1"))
        self.assertFalse(self.applies('platform_release >= "20.0"', platform_release="9.1"))
        self.assertTrue(self.applies('platform_release == "27.*"', platform_release="27.3.0"))
        self.assertTrue(self.applies('"3.9" < implementation_version', implementation_version="3.10.1"))

    def test_markers_that_are_not_versions_order_as_strings(self):
        env = {"platform_release": "5.15.0-91-generic"}
        self.assertTrue(self.applies('platform_release >= "5.0"', **env))
        self.assertFalse(self.applies('platform_release < "5.0"', **env))
        self.assertTrue(self.applies('platform_release == "5.15.0-91-generic"', **env))

    def test_platform_release_marker_is_a_conflict_not_unverifiable(self):
        self.dist("app", "1.0", 'x<1; platform_release >= "0"')
        out = self.check("x==5")
        self.assertEqual((len(out["conflicts"]), out["unverifiable"]), (1, []))

    def test_implementation_version_is_in_the_environment(self):
        release = "%d.%d.%d" % sys.implementation.version[:3]
        self.assertTrue(cc.marker_env()["implementation_version"].startswith(release))

    def test_a_decided_and_or_ignores_a_right_side_that_cannot_be_evaluated(self):
        bad = ('weird_variable == "a"', 'os_name ~= "zzz"', '(weird_variable == "a" or os_name == "b")')
        for right in bad:
            self.assertFalse(self.applies('os_name == "zzz" and ' + right), right)
            self.assertTrue(self.applies('os_name != "zzz" or ' + right), right)
            for marker in ('os_name != "zzz" and ' + right, 'os_name == "zzz" or ' + right):
                with self.assertRaises(ValueError, msg=marker):
                    self.applies(marker)

    def test_a_skipped_right_side_must_still_be_well_formed(self):
        for marker in ('os_name == "zzz" and', 'os_name == "zzz" and (os_name == "a"'):
            with self.assertRaises(ValueError, msg=marker):
                self.applies(marker)

    # --- a corrupt distribution does not abort the check ---

    def corrupt(self, name, version):
        folder = os.path.join(self.dir, "%s-%s.dist-info" % (name, version))
        os.makedirs(folder)
        with open(os.path.join(folder, "METADATA"), "wb") as f:
            f.write(b"Metadata-Version: 2.1\nName: " + name.encode() + b"\nSummary: caf\xe9 \xff\xfe\n")

    def test_non_utf8_metadata_is_unverifiable_and_the_rest_is_still_checked(self):
        self.corrupt("broken", "1.0")
        self.dist("app", "1.0", "x<1")
        out = self.check("x==5")
        self.assertEqual(self.conflict(out, "app")["violated"], "<1")
        self.assertEqual(len(out["unverifiable"]), 1, out)
        self.assertEqual(out["unverifiable"][0]["dependent"], "broken-1.0")
        self.assertIn("unreadable", out["unverifiable"][0]["reason"])

    # --- script ---

    def run_script(self, *args):
        return subprocess.run([sys.executable, "-I", SCRIPT, *args], capture_output=True, text=True)

    def test_script_prints_json_and_exits_zero(self):
        proc = self.run_script("definitely-not-installed-zzz==1.0")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout), {"conflicts": [], "unverifiable": []})

    def test_script_with_no_arguments_prints_empty_lists(self):
        proc = self.run_script()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout), {"conflicts": [], "unverifiable": []})

    def test_script_refuses_an_argument_that_is_not_name_equals_version(self):
        for bad in ["numpy", "numpy>=1", "==1", "numpy==", "-r==1", "numpy==1 2", "numpy==../x"]:
            proc = self.run_script(bad)
            self.assertEqual(proc.returncode, 1, bad)
            self.assertIn("Expected <name>==<version>", proc.stderr)


if __name__ == "__main__":
    unittest.main()
