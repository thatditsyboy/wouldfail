"""TC-MUT-072: helper output on the shared fixtures equals the committed golden JSON, on every
interpreter the suite runs under (the CI matrix covers 3.10-3.14). The same goldens are read by
the TypeScript bridge tests. Regenerate with UPDATE_GOLDEN=1, run `npm run format` (Biome owns
the JSON layout; the comparison is on parsed JSON) and review the diff (02 §7.2).
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any

from support import PYTHON_DIR, helper

REPO = PYTHON_DIR.parent
FIXTURES = REPO / "test" / "fixtures" / "py"
GOLDEN = REPO / "test" / "golden" / "py-helper"
UPDATE = os.environ.get("UPDATE_GOLDEN") == "1"

MUTANT_FIXTURES = (
    "operators",
    "skiplist",
    "constant_skip",
    "clamp_equiv",
    "bytecode_equiv",
    "dedupe",
    "crlf_bom",
    "latin1_ascii",
    "latin1_nonascii",
    "undeclared_latin1",
)


def check(case: unittest.TestCase, name: str, response: dict[str, Any]) -> None:
    path = GOLDEN / f"{name}.json"
    if UPDATE:
        GOLDEN.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(response, indent=2, sort_keys=True, ensure_ascii=False) + "\n")
    case.assertEqual(response, json.loads(path.read_text(encoding="utf-8")), name)


# TC-MUT-022 runs the skip-list fixture with `skipCalls: ["metrics.*"]`.
EXTRA: dict[str, dict[str, Any]] = {"skiplist": {"skipCalls": ["metrics.*"]}}


def mutants_of(name: str) -> dict[str, Any]:
    """Runs `mutants` on a fixture copy (the helper reads by absolute path, never the repo)."""
    with tempfile.TemporaryDirectory() as tmp:
        target = Path(tmp) / f"{name}.py"
        shutil.copyfile(FIXTURES / f"{name}.py", target)
        request = {"command": "mutants", "path": str(target), "changedLines": None, **EXTRA.get(name, {})}
        response = helper.handle(request)
    assert response["ok"], response
    return response


@unittest.skipUnless(FIXTURES.is_dir(), "repository fixtures not available")
class GoldenTest(unittest.TestCase):
    def test_mutants_goldens(self) -> None:
        for name in MUTANT_FIXTURES:
            with self.subTest(fixture=name):
                check(self, f"mutants-{name}", mutants_of(name))

    def test_skiplist_has_no_mutants(self) -> None:
        self.assertEqual(mutants_of("skiplist")["mutants"], [])

    def test_constant_skip_mutates_only_the_fstring_expression(self) -> None:
        constants = [m for m in mutants_of("constant_skip")["mutants"] if m["operator"] == "constant"]
        self.assertEqual([(m["function"], m["original"], m["replacement"]) for m in constants], [("must", "1", "2")])

    def test_clamp_marks_exactly_the_clamp_shapes(self) -> None:
        boundary = {
            m["function"]: m["statusReason"]
            for m in mutants_of("clamp_equiv")["mutants"]
            if m["operator"] == "boundary"
        }
        self.assertEqual(
            boundary,
            {
                "cap": "pattern:clamp",
                "cap_expr": "pattern:clamp",
                "not_clamp_offset": None,
                "not_clamp_raise": None,
                "not_clamp_other_bound": None,
            },
        )

    def test_encoding_outcomes(self) -> None:
        self.assertIsNone(mutants_of("latin1_ascii")["skipped"])
        # P4-W1: any codec Python accepts through a cookie is decoded and spliced in that codec.
        nonascii = mutants_of("latin1_nonascii")
        self.assertIsNone(nonascii["skipped"])
        self.assertEqual(nonascii["encoding"], "iso8859-1")
        self.assertEqual(mutants_of("undeclared_latin1")["skipped"], "encoding")
        crlf = mutants_of("crlf_bom")
        self.assertTrue(crlf["bom"])
        data = (FIXTURES / "crlf_bom.py").read_bytes()
        for m in crlf["mutants"]:
            self.assertEqual(data[m["start"] : m["end"]].decode(), m["original"])
            self.assertEqual(base64.b64decode(m["originalBytes"]), data[m["start"] : m["end"]])

    def test_testblocks_golden(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "test_sample.py"
            shutil.copyfile(FIXTURES / "test_sample.py", target)
            response = helper.handle({"command": "testblocks", "path": str(target)})
        check(self, "testblocks-test_sample", response)

    def test_imports_golden(self) -> None:
        root = FIXTURES / "imports"
        files = sorted(p.relative_to(root).as_posix() for p in root.rglob("*.py"))
        tests = [f for f in files if f.rsplit("/", 1)[-1].startswith("test_")]
        with tempfile.TemporaryDirectory() as tmp:
            copy = Path(tmp) / "pkg"
            shutil.copytree(root, copy)
            response = helper.handle(
                {
                    "command": "imports",
                    "root": str(copy),
                    "files": files,
                    "tests": tests,
                    "targets": ["src/proj/core.py", "lib/util.py", "ns/part/mod.py"],
                    "pythonpath": ["lib"],
                }
            )
        check(self, "imports-tree", response)

    def test_validate_golden(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "bytecode_equiv.py"
            shutil.copyfile(FIXTURES / "bytecode_equiv.py", target)
            data = target.read_bytes()
            plus = data.rindex(b"0 + 0") + 2  # the code, not the docstring
            minus = data.rindex(b"a - b") + 2
            response = helper.handle(
                {
                    "command": "validate",
                    "path": str(target),
                    "mutants": [
                        {"start": plus, "end": plus + 1, "replacement": "-"},
                        {"start": minus, "end": minus + 1, "replacement": "+"},
                        {"start": minus, "end": minus + 1, "replacement": "+*"},
                    ],
                }
            )
        check(self, "validate-bytecode_equiv", response)


if __name__ == "__main__":
    unittest.main()
