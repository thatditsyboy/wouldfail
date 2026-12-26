"""Helper protocol and packaging tests. Run: python3 -m unittest discover -s python/tests -v"""

from __future__ import annotations

import ast
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from support import helper

PYTHON_DIR = Path(__file__).resolve().parent.parent
SHIPPED = ("wouldfail_helper.py", "wouldfail_pytest.py")


def run_helper(payload: bytes) -> tuple[int, dict[str, object]]:
    """Runs the helper the way the CLI will: -I -S, temp cwd, JSON over stdio."""
    with tempfile.TemporaryDirectory() as cwd:
        proc = subprocess.run(
            [sys.executable, "-I", "-S", str(PYTHON_DIR / "wouldfail_helper.py")],
            input=payload,
            capture_output=True,
            cwd=cwd,
            timeout=30,
            check=False,
        )
    return proc.returncode, json.loads(proc.stdout.decode("utf-8"))


class HelperProtocolTest(unittest.TestCase):
    def test_version(self) -> None:
        code, response = run_helper(b'{"command": "version"}')
        self.assertEqual(code, 0)
        self.assertEqual(response["ok"], True)
        self.assertEqual(response["protocol"], 3)
        self.assertEqual(response["python"], list(sys.version_info[:3]))
        self.assertEqual(
            response["commands"], ["facts", "imports", "mutants", "testblocks", "validate", "version"]
        )

    def test_command_without_its_fields_is_a_bad_request(self) -> None:
        for command in ("mutants", "imports", "testblocks", "validate"):
            code, response = run_helper(json.dumps({"command": command}).encode())
            self.assertEqual(code, 2)
            self.assertEqual(response["error"]["code"], "bad-request")  # type: ignore[index]

    def test_unknown_command(self) -> None:
        code, response = run_helper(b'{"command": "nope"}')
        self.assertEqual(code, 2)
        self.assertEqual(response["error"]["code"], "unknown-command")  # type: ignore[index]

    def test_bad_json(self) -> None:
        code, response = run_helper(b"{not json")
        self.assertEqual(code, 2)
        self.assertEqual(response["error"]["code"], "bad-json")  # type: ignore[index]

    def test_non_object_request(self) -> None:
        code, response = run_helper(b"[1, 2]")
        self.assertEqual(code, 2)
        self.assertEqual(response["error"]["code"], "bad-request")  # type: ignore[index]


class MainTest(unittest.TestCase):
    """main() in-process, so coverage sees the stdio plumbing the subprocess tests exercise."""

    def call(self, raw: bytes) -> tuple[int, dict[str, object]]:
        import io
        from unittest import mock

        stdin = mock.Mock()
        stdin.buffer = io.BytesIO(raw)
        stdout = io.StringIO()
        with mock.patch.object(sys, "stdin", stdin), mock.patch.object(sys, "stdout", stdout):
            code = helper.main()
        return code, json.loads(stdout.getvalue())

    def test_ok_and_errors(self) -> None:
        self.assertEqual(self.call(b'{"command": "version"}')[0], 0)
        self.assertEqual(self.call(b"\xff")[1]["error"]["code"], "bad-json")  # type: ignore[index]
        big = b" " * (helper.MAX_REQUEST_BYTES + 1)
        self.assertEqual(self.call(big)[1]["error"]["code"], "bad-request")  # type: ignore[index]

    def test_internal_errors_are_answered(self) -> None:
        from unittest import mock

        with mock.patch.object(helper, "handle", side_effect=RuntimeError("boom")):
            code, response = self.call(b'{"command": "version"}')
        self.assertEqual(code, 2)
        self.assertEqual(response["error"]["code"], "internal")  # type: ignore[index]

    def test_io_errors(self) -> None:
        response = helper.handle({"command": "mutants", "path": "/nonexistent/x.py", "changedLines": None})
        self.assertEqual(response["error"]["code"], "io-error")

    def test_bad_option_fields(self) -> None:
        bad = [
            {"changedLines": [0]},
            {"changedLines": "1"},
            {"operators": {"nope": True}},
            {"operators": []},
            {"skipCalls": [1]},
        ]
        for extra in bad:
            response = helper.handle({"command": "mutants", "path": "/x.py", **extra})
            self.assertEqual(response["error"]["code"], "bad-request", extra)
        response = helper.handle({"command": "validate", "path": "/x.py", "mutants": "no"})
        self.assertEqual(response["error"]["code"], "bad-request")

    def test_symlink_is_not_followed(self) -> None:
        import os

        with tempfile.TemporaryDirectory() as tmp:
            real = os.path.join(tmp, "real.py")
            link = os.path.join(tmp, "link.py")
            with open(real, "w") as handle:
                handle.write("def f(a):\n    return a\n")
            os.symlink(real, link)
            response = helper.handle({"command": "mutants", "path": link, "changedLines": None})
        self.assertEqual(response["error"]["code"], "io-error")


class ParentWatchTest(unittest.TestCase):
    """m-D1: an orphaned helper exits at once instead of finishing its work."""

    def test_exits_when_the_parent_changes(self) -> None:
        code = (
            "import sys, time; sys.path.insert(0, sys.argv[1]); import wouldfail_helper as h; "
            "h.watch_parent(-1, 0.01); time.sleep(10); print('still running')"
        )
        done = subprocess.run(
            [sys.executable, "-I", "-c", code, str(PYTHON_DIR)],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
        self.assertEqual(done.returncode, 3)
        self.assertNotIn("still running", done.stdout)

    def test_keeps_running_while_the_parent_lives(self) -> None:
        import os
        import threading

        thread = helper.watch_parent(os.getppid(), 0.01)
        threading.Event().wait(0.05)
        self.assertTrue(thread.is_alive())


class StdlibOnlyTest(unittest.TestCase):
    """TC-MUT-074, TC-REL-015 (REL-34): shipped Python files import nothing outside the standard library."""

    def test_imports_are_stdlib(self) -> None:
        stdlib = getattr(sys, "stdlib_module_names", None)
        if stdlib is None:
            self.skipTest("sys.stdlib_module_names needs Python 3.10+")
        for name in SHIPPED:
            tree = ast.parse((PYTHON_DIR / name).read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    roots = [alias.name.split(".")[0] for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    roots = [node.module.split(".")[0]]
                else:
                    continue
                for root in roots:
                    self.assertTrue(
                        root in stdlib or root == "__future__",
                        f"{name} imports non-stdlib module {root!r}",
                    )


if __name__ == "__main__":
    unittest.main()
