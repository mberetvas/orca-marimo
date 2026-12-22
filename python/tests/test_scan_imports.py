"""Tests for python/scan_imports.py. Stdlib only; each test works in its own temp dir.

Run: uv run --no-project --python 3.12 python -m unittest discover -s python/tests -v
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scan_imports.py")


class ScanImportsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = os.path.realpath(self._tmp.name)

    def write(self, name, text):
        path = os.path.join(self.dir, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path

    def run_script(self, *paths, check=True):
        proc = subprocess.run(
            [sys.executable, "-I", SCRIPT, *paths], capture_output=True, text=True
        )
        if check:
            self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc

    def scan(self, *paths):
        return json.loads(self.run_script(*paths).stdout)

    def test_plain_import_is_missing_with_its_line(self):
        nb = self.write("nb.py", "import dlt\n")
        out = self.scan(nb)
        self.assertEqual(out["python"], "%d.%d.%d" % sys.version_info[:3])
        self.assertEqual(
            out["missing"],
            [
                {
                    "module": "dlt",
                    "top": "dlt",
                    "locations": [{"file": nb, "line": 1}],
                    "optional": False,
                }
            ],
        )

    def test_stdlib_imports_are_not_missing(self):
        nb = self.write("nb.py", "import os, json\nfrom collections import abc\n")
        self.assertEqual(self.scan(nb)["missing"], [])

    def test_relative_imports_are_skipped(self):
        nb = self.write("nb.py", "from . import x\nfrom .pkg import y\n")
        self.assertEqual(self.scan(nb)["missing"], [])

    def test_sibling_module_file_is_local(self):
        self.write("utils.py", "def f(): pass\n")
        nb = self.write("nb.py", "from utils import f\n")
        self.assertEqual(self.scan(nb)["missing"], [])

    def test_sibling_folder_is_local(self):
        self.write("helpers/thing.py", "")
        nb = self.write("nb.py", "import helpers.thing\n")
        self.assertEqual(self.scan(nb)["missing"], [])

    def test_sibling_package_and_nested_namespace_folders_are_local(self):
        self.write("regular/__init__.py", "")
        self.write("space/a/b/c.py", "")
        nb = self.write("nb.py", "import regular\nimport space.a.b.c\n")
        self.assertEqual(self.scan(nb)["missing"], [])

    def test_sibling_folder_without_code_does_not_hide_a_missing_package(self):
        os.makedirs(os.path.join(self.dir, "empty"))
        self.write("data/rows.csv", "a\n")
        self.write("cached/__pycache__/x.cpython-312.pyc", "")
        self.write("hidden/.venv/x.py", "")
        self.write("deep/a/b/c/d/x.py", "")
        names = ["cached", "data", "deep", "empty", "hidden"]
        nb = self.write("nb.py", "".join("import %s\n" % n for n in names))
        self.assertEqual(sorted(r["module"] for r in self.scan(nb)["missing"]), names)

    def test_type_checking_imports_are_optional(self):
        nb = self.write(
            "nb.py",
            "from typing import TYPE_CHECKING\nimport typing\nimport typing as t\n"
            "if TYPE_CHECKING:\n    import aaa\n"
            "if typing.TYPE_CHECKING:\n    import bbb\n"
            "def cell():\n    if t.TYPE_CHECKING:\n        from ccc import X\n",
        )
        rows = {r["module"]: r["optional"] for r in self.scan(nb)["missing"]}
        self.assertEqual(rows, {"aaa": True, "bbb": True, "ccc": True})

    def test_type_checking_else_branch_and_runtime_import_are_not_optional(self):
        nb = self.write(
            "nb.py",
            "if TYPE_CHECKING:\n    import aaa\nelse:\n    import bbb\nimport aaa\n"
            "if other.TYPE_CHECKING:\n    import ccc\n",
        )
        rows = {r["module"]: r["optional"] for r in self.scan(nb)["missing"]}
        self.assertEqual(rows, {"aaa": False, "bbb": False, "ccc": False})

    def test_import_guarded_by_import_error_is_optional(self):
        nb = self.write("nb.py", "try:\n    import orjson\nexcept ImportError:\n    pass\n")
        (row,) = self.scan(nb)["missing"]
        self.assertEqual(row["module"], "orjson")
        self.assertTrue(row["optional"])
        self.assertEqual(row["locations"], [{"file": nb, "line": 2}])

    def test_module_not_found_and_bare_except_are_optional(self):
        nb = self.write(
            "nb.py",
            "try:\n    import aaa\nexcept ModuleNotFoundError:\n    aaa = None\n"
            "try:\n    import bbb\nexcept:\n    bbb = None\n"
            "try:\n    import ccc\nexcept (KeyError, ImportError):\n    ccc = None\n",
        )
        rows = {r["module"]: r["optional"] for r in self.scan(nb)["missing"]}
        self.assertEqual(rows, {"aaa": True, "bbb": True, "ccc": True})

    def test_other_handlers_and_handler_bodies_are_not_optional(self):
        nb = self.write(
            "nb.py",
            "try:\n    import aaa\nexcept KeyError:\n    pass\n"
            "try:\n    pass\nexcept ImportError:\n    import bbb\n",
        )
        rows = {r["module"]: r["optional"] for r in self.scan(nb)["missing"]}
        self.assertEqual(rows, {"aaa": False, "bbb": False})

    def test_optional_only_when_every_location_is_guarded(self):
        nb = self.write(
            "nb.py", "import zzz\ntry:\n    import zzz\nexcept ImportError:\n    pass\n"
        )
        (row,) = self.scan(nb)["missing"]
        self.assertFalse(row["optional"])
        self.assertEqual([loc["line"] for loc in row["locations"]], [1, 3])

    def test_dotted_import_keeps_the_full_module(self):
        nb = self.write("nb.py", "import google.cloud.bigquery\n")
        (row,) = self.scan(nb)["missing"]
        self.assertEqual(row["module"], "google.cloud.bigquery")
        self.assertEqual(row["top"], "google")

    def test_from_import_uses_the_module_not_the_name(self):
        nb = self.write("nb.py", "from dlt.sources import rest\n")
        (row,) = self.scan(nb)["missing"]
        # `dlt` is missing too, so the submodule folds into it; `rest` is never part of the name.
        self.assertEqual(row["module"], "dlt")

    def test_from_import_of_a_namespace_package_yields_each_name_as_a_submodule(self):
        nb = self.write(
            "nb.py",
            "from google.cloud import bigquery\nfrom google import genai as g\n"
            "from azure.mgmt import compute, network\nfrom azure import identity\n",
        )
        rows = {r["module"]: r for r in self.scan(nb)["missing"]}
        self.assertEqual(
            sorted(rows),
            [
                "azure.identity",
                "azure.mgmt.compute",
                "azure.mgmt.network",
                "google.cloud.bigquery",
                "google.genai",
            ],
        )
        self.assertEqual(rows["google.cloud.bigquery"]["top"], "google")
        self.assertEqual(rows["google.cloud.bigquery"]["locations"], [{"file": nb, "line": 1}])
        self.assertEqual(rows["azure.mgmt.network"]["locations"], [{"file": nb, "line": 3}])

    def test_namespace_from_import_keeps_the_guard(self):
        nb = self.write(
            "nb.py",
            "try:\n    from google.cloud import bigquery\nexcept ImportError:\n    pass\n"
            "from google.cloud import storage\n",
        )
        rows = {r["module"]: r["optional"] for r in self.scan(nb)["missing"]}
        self.assertEqual(rows, {"google.cloud.bigquery": True, "google.cloud.storage": False})

    def test_sibling_namespace_submodules_stay_separate_rows(self):
        nb = self.write(
            "nb.py",
            "from google.cloud import bigquery\nimport google.cloud.storage\n"
            "from google.cloud.secretmanager import SecretManagerServiceClient\n",
        )
        rows = {r["module"]: r for r in self.scan(nb)["missing"]}
        self.assertEqual(
            sorted(rows),
            ["google.cloud.bigquery", "google.cloud.secretmanager", "google.cloud.storage"],
        )
        for row in rows.values():
            self.assertEqual(len(row["locations"]), 1)

    def test_a_missing_namespace_is_not_a_fold_target(self):
        nb = self.write(
            "nb.py",
            "import google\nimport google.cloud\nfrom google.cloud import bigquery\n"
            "import azure.mgmt\nfrom azure.mgmt import compute\n",
        )
        rows = {r["module"]: r for r in self.scan(nb)["missing"]}
        self.assertEqual(
            sorted(rows),
            ["azure.mgmt", "azure.mgmt.compute", "google", "google.cloud", "google.cloud.bigquery"],
        )
        self.assertEqual(rows["google.cloud.bigquery"]["locations"], [{"file": nb, "line": 3}])

    def test_from_import_of_a_namespace_with_a_star_keeps_the_namespace(self):
        nb = self.write("nb.py", "from google.cloud import *\n")
        (row,) = self.scan(nb)["missing"]
        self.assertEqual(row["module"], "google.cloud")

    def test_from_import_of_a_package_under_a_namespace_keeps_the_module(self):
        nb = self.write("nb.py", "from google.cloud.bigquery import Client\n")
        (row,) = self.scan(nb)["missing"]
        self.assertEqual(row["module"], "google.cloud.bigquery")

    def test_imports_inside_functions_are_found(self):
        nb = self.write("nb.py", "def cell():\n    import dlt\n    return dlt\n")
        (row,) = self.scan(nb)["missing"]
        self.assertEqual(row["locations"], [{"file": nb, "line": 2}])

    def test_submodules_of_a_missing_module_fold_into_it(self):
        # Three imports of one package must not become three rows to install.
        nb = self.write(
            "nb.py",
            "import dlt\nfrom dlt.sources.helpers import rest_client\n"
            "from dlt.sources.helpers.rest_client.paginators import X\nimport other.sub\n",
        )
        rows = {r["module"]: r for r in self.scan(nb)["missing"]}
        self.assertEqual(sorted(rows), ["dlt", "other"])
        self.assertEqual([loc["line"] for loc in rows["dlt"]["locations"]], [1, 2, 3])
        self.assertFalse(rows["dlt"]["optional"])

    def test_folded_submodules_keep_optional_only_when_all_guarded(self):
        nb = self.write(
            "nb.py",
            "try:\n    import orjson\nexcept ImportError:\n    pass\n"
            "import orjson.fragment\n",
        )
        (row,) = self.scan(nb)["missing"]
        self.assertEqual(row["module"], "orjson")
        self.assertFalse(row["optional"])

    def test_output_from_an_imported_parent_stays_off_stdout(self):
        # The script runs with -I from a temp dir, so the noisy package is put on the path by hand.
        self.write(
            "site/noisy/__init__.py",
            "import atexit, os, sys\n"
            "print('banner')\n"
            "os.write(1, b'low level\\n')\n"
            "atexit.register(lambda: print('bye'))\n"
            "atexit.register(os.write, 1, b'low bye\\n')\n",
        )
        nb = self.write("nb.py", "import noisy.locals\n")
        code = "import sys, runpy\nsys.path.append(%r)\nsys.argv = [%r, %r]\nrunpy.run_path(%r, run_name='__main__')\n"
        code = code % (os.path.join(self.dir, "site"), SCRIPT, nb, SCRIPT)
        proc = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        (row,) = json.loads(proc.stdout)["missing"]
        self.assertEqual(row["module"], "noisy.locals")
        self.assertEqual(len(proc.stdout.splitlines()), 1)
        for text in ("banner", "low level", "bye", "low bye"):
            self.assertIn(text, proc.stderr)

    def test_submodules_fold_into_a_missing_package_that_is_not_imported_itself(self):
        nb = self.write(
            "nb.py",
            "from sklearn.model_selection import x\n"
            "try:\n    from sklearn.linear_model import y\nexcept ImportError:\n    pass\n"
            "import sklearn.a, sklearn.b\n",
        )
        (row,) = self.scan(nb)["missing"]
        self.assertEqual((row["module"], row["top"]), ("sklearn", "sklearn"))
        self.assertEqual([loc["line"] for loc in row["locations"]], [1, 3, 6])
        self.assertFalse(row["optional"])

    def test_folding_stops_below_a_namespace(self):
        nb = self.write(
            "nb.py",
            "import google.protobuf.json_format\nfrom google.protobuf.message import M\n"
            "from azure.storage.blob import B\nfrom azure.storage import queue\n",
        )
        self.assertEqual(
            sorted(r["module"] for r in self.scan(nb)["missing"]),
            ["azure.storage.blob", "azure.storage.queue", "google.protobuf"],
        )

    def test_several_notebooks_group_by_module(self):
        a = self.write("a.py", "import dlt\n")
        b = self.write("b.py", "import os\n\nimport dlt\n")
        (row,) = self.scan(a, b)["missing"]
        self.assertEqual(
            row["locations"], [{"file": a, "line": 1}, {"file": b, "line": 3}]
        )

    def test_local_check_is_relative_to_each_notebook(self):
        self.write("sub/utils.py", "")
        a = self.write("a.py", "import utils\n")
        b = self.write("sub/b.py", "import utils\n")
        (row,) = self.scan(a, b)["missing"]
        self.assertEqual(row["locations"], [{"file": a, "line": 1}])

    def test_syntax_error_exits_non_zero_with_a_last_line(self):
        nb = self.write("nb.py", "import (\n")
        proc = self.run_script(nb, check=False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, "")
        self.assertIn("nb.py", proc.stderr.strip().splitlines()[-1])

    def test_missing_file_exits_non_zero(self):
        proc = self.run_script(os.path.join(self.dir, "nope.py"), check=False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("nope.py", proc.stderr.strip().splitlines()[-1])

    def test_no_arguments_exits_non_zero(self):
        self.assertNotEqual(self.run_script(check=False).returncode, 0)

    def test_python_older_than_3_10_is_refused(self):
        # Run the script with a faked old version: it must stop before doing any work.
        runner = (
            "import sys, runpy\n"
            "sys.version_info = (3, 9, 0, 'final', 0)\n"
            "sys.argv = [%r, %r]\n"
            "runpy.run_path(%r, run_name='__main__')\n"
        )
        nb = self.write("nb.py", "import dlt\n")
        code = runner % (SCRIPT, nb, SCRIPT)
        proc = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, "")
        self.assertIn("3.10", proc.stderr.strip().splitlines()[-1])


if __name__ == "__main__":
    unittest.main()
