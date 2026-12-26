"""Shared helpers for the helper and plugin tests (stdlib only)."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from types import ModuleType
from typing import Any

PYTHON_DIR = Path(__file__).resolve().parent.parent
HELPER_PATH = PYTHON_DIR / "wouldfail_helper.py"
PLUGIN_PATH = PYTHON_DIR / "wouldfail_pytest.py"


def load(path: Path, name: str) -> ModuleType:
    """Imports a shipped file by path, the way coverage can see it."""
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


helper = load(HELPER_PATH, "wouldfail_helper")


def run_helper(payload: bytes, python: str = sys.executable) -> tuple[int, dict[str, Any]]:
    """Runs the helper the way the CLI does: -I -S, temp cwd, JSON over stdio (SEC-25)."""
    with tempfile.TemporaryDirectory() as cwd:
        proc = subprocess.run(
            [python, "-I", "-S", str(HELPER_PATH)],
            input=payload,
            capture_output=True,
            cwd=cwd,
            timeout=60,
            check=False,
        )
    return proc.returncode, json.loads(proc.stdout.decode("utf-8"))


def mutants(
    source: str | bytes,
    changed: list[int] | None = None,
    **request: Any,
) -> list[dict[str, Any]]:
    """Runs the `mutants` command on `source` written to a temp file (in-process)."""
    data = source.encode("utf-8") if isinstance(source, str) else source
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "mod.py"
        path.write_bytes(data)
        response = helper.handle(
            {"command": "mutants", "path": str(path), "changedLines": changed, **request}
        )
    assert response["ok"], response
    assert response["skipped"] is None, response
    return response["mutants"]


def mutants_response(source: str | bytes, **request: Any) -> dict[str, Any]:
    data = source.encode("utf-8") if isinstance(source, str) else source
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "mod.py"
        path.write_bytes(data)
        return helper.handle(
            {"command": "mutants", "path": str(path), "changedLines": None, **request}
        )


def apply(source: bytes, mutant: dict[str, Any]) -> bytes:
    return source[: mutant["start"]] + mutant["replacement"].encode() + source[mutant["end"] :]


def pairs(found: list[dict[str, Any]], operator: str | None = None) -> list[tuple[str, str, str]]:
    return [
        (m["operator"], m["original"], m["replacement"])
        for m in found
        if operator is None or m["operator"] == operator
    ]
