"""`imports`: static candidate tests per source file (TC-SEL-004, 02 §2.6 stage 1)."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any

from support import helper

PLAIN = "def f():\n    return 1\n"


def graph(tree: dict[str, str], targets: list[str], **extra: Any) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for rel, text in tree.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        files = sorted(tree)
        tests = [f for f in files if f.rsplit("/", 1)[-1].startswith("test_")]
        response = helper.handle(
            {
                "command": "imports",
                "root": str(root),
                "files": files,
                "tests": tests,
                "targets": targets,
                **extra,
            }
        )
    assert response["ok"], response
    return response


class LayoutTest(unittest.TestCase):
    def test_flat_layout_absolute_and_transitive(self) -> None:
        tree = {
            "app/__init__.py": "",
            "app/limits.py": PLAIN,
            "app/auth.py": "from app.limits import f\n",
            "tests/test_auth.py": "import app.auth\n",
            "tests/test_other.py": "import json\n",
        }
        out = graph(tree, ["app/limits.py"])
        self.assertEqual(out["candidates"], {"app/limits.py": ["tests/test_auth.py"]})

    def test_relative_imports(self) -> None:
        tree = {
            "pkg/__init__.py": "",
            "pkg/sub/__init__.py": "from .. import core\n",
            "pkg/core.py": PLAIN,
            "pkg/sub/api.py": "from ..core import f\nfrom . import helpers\n",
            "pkg/sub/helpers.py": PLAIN,
            "tests/test_api.py": "from pkg.sub import api\n",
            "tests/test_helpers.py": "from pkg.sub.helpers import f\n",
        }
        out = graph(tree, ["pkg/core.py", "pkg/sub/helpers.py"])
        # Importing pkg.sub runs pkg/sub/__init__.py, which imports core; api imports helpers.
        self.assertEqual(
            out["candidates"],
            {
                "pkg/core.py": ["tests/test_api.py", "tests/test_helpers.py"],
                "pkg/sub/helpers.py": ["tests/test_api.py", "tests/test_helpers.py"],
            },
        )

    def test_src_layout(self) -> None:
        tree = {
            "src/proj/__init__.py": "",
            "src/proj/calc.py": PLAIN,
            "tests/test_calc.py": "from proj import calc\n",
        }
        out = graph(tree, ["src/proj/calc.py"])
        self.assertEqual(out["candidates"], {"src/proj/calc.py": ["tests/test_calc.py"]})

    def test_namespace_package(self) -> None:
        tree = {
            "ns/part/mod.py": PLAIN,
            "tests/test_mod.py": "from ns.part.mod import f\n",
        }
        out = graph(tree, ["ns/part/mod.py"])
        self.assertEqual(out["candidates"], {"ns/part/mod.py": ["tests/test_mod.py"]})

    def test_pythonpath_ini(self) -> None:
        tree = {
            "lib/util.py": PLAIN,
            "tests/test_util.py": "import util\n",
        }
        self.assertEqual(graph(tree, ["lib/util.py"])["candidates"], {"lib/util.py": []})
        out = graph(tree, ["lib/util.py"], pythonpath=["lib", "../escape", "missing"])
        self.assertEqual(out["candidates"], {"lib/util.py": ["tests/test_util.py"]})

    def test_rootdir_basedir_of_tests(self) -> None:
        """pytest's prepend mode puts the test's first non-package ancestor on sys.path."""
        tree = {
            "tests/helpers.py": "from app import f\n",
            "tests/test_a.py": "import helpers\n",
            "app.py": PLAIN,
        }
        out = graph(tree, ["app.py"])
        self.assertEqual(out["candidates"], {"app.py": ["tests/test_a.py"]})

    def test_ancestor_conftest_imports(self) -> None:
        tree = {
            "conftest.py": "from pkg import db\n",
            "pkg/__init__.py": "",
            "pkg/db.py": PLAIN,
            "tests/unit/conftest.py": "pytest_plugins = ['pkg.fixtures']\n",
            "pkg/fixtures.py": PLAIN,
            "tests/unit/test_x.py": "def test_x():\n    pass\n",
            "other/test_y.py": "def test_y():\n    pass\n",
        }
        out = graph(tree, ["pkg/db.py", "pkg/fixtures.py"])
        self.assertEqual(
            out["candidates"],
            {
                "pkg/db.py": ["other/test_y.py", "tests/unit/test_x.py"],
                "pkg/fixtures.py": ["tests/unit/test_x.py"],
            },
        )

    def test_dynamic_imports_and_patch_targets(self) -> None:
        tree = {
            "pkg/__init__.py": "",
            "pkg/quota.py": PLAIN,
            "pkg/late.py": PLAIN,
            "tests/test_q.py": "from unittest import mock\n@mock.patch('pkg.quota.f')\ndef test_q(m):\n    pass\n",
            "tests/test_l.py": "import importlib\nm = importlib.import_module('pkg.late')\nn = __import__('.x')\n",
        }
        out = graph(tree, ["pkg/quota.py", "pkg/late.py"])
        self.assertEqual(
            out["candidates"],
            {"pkg/quota.py": ["tests/test_q.py"], "pkg/late.py": ["tests/test_l.py"]},
        )

    def test_unparsed_file_selects_conservatively(self) -> None:
        tree = {
            "a.py": PLAIN,
            "b.py": PLAIN,
            "tests/test_bad.py": "def broken(:\n",
            "tests/test_ok.py": "import a\n",
            "tests/test_via.py": "import shaky\n",
            "tests/shaky.py": "x = (\n",
        }
        out = graph(tree, ["a.py", "b.py"])
        self.assertEqual(out["unparsed"], ["tests/shaky.py", "tests/test_bad.py"])
        self.assertEqual(
            out["candidates"],
            {
                "a.py": ["tests/test_bad.py", "tests/test_ok.py", "tests/test_via.py"],
                "b.py": ["tests/test_bad.py", "tests/test_via.py"],
            },
        )

    def test_import_cycles_terminate(self) -> None:
        tree = {"a.py": "import b\n", "b.py": "import a\n", "tests/test_a.py": "import a\n"}
        out = graph(tree, ["b.py"])
        self.assertEqual(out["candidates"], {"b.py": ["tests/test_a.py"]})

    def test_relative_import_above_root_is_ignored(self) -> None:
        tree = {"m.py": "from ... import nothing\n", "tests/test_m.py": "import m\n"}
        self.assertEqual(graph(tree, ["m.py"])["candidates"], {"m.py": ["tests/test_m.py"]})


class RequestTest(unittest.TestCase):
    def test_unsafe_paths_are_refused(self) -> None:
        for bad in ("../x.py", "/abs.py", "a//b.py", "a/./b.py", "a\\b.py", ""):
            response = helper.handle(
                {"command": "imports", "root": "/tmp", "files": [bad], "tests": [], "targets": []}
            )
            self.assertEqual(response["error"]["code"], "bad-request", bad)

    def test_root_must_be_absolute(self) -> None:
        response = helper.handle(
            {"command": "imports", "root": "rel", "files": [], "tests": [], "targets": []}
        )
        self.assertEqual(response["error"]["code"], "bad-request")


if __name__ == "__main__":
    unittest.main()
