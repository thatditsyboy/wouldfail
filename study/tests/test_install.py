"""Tests for study/runner/install_plan.py and study/containers/install.sh (with stub package managers)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
STUDY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(STUDY / "runner"))
import install_plan as P  # noqa: E402

DATE = "2026-09-01T10:00:00Z"


def repo(files):
    d = tempfile.mkdtemp()
    for name, text in files.items():
        Path(d, name).write_text(text)
    return Path(d)


class NodeSelection(unittest.TestCase):
    def test_semver_subset(self):
        v24, v22 = P.NODE_VERSIONS["24"], P.NODE_VERSIONS["22"]
        cases = {">=18": (True, True), "^22": (False, True), "20.x || 22.x": (False, True), ">=18 <23": (False, True),
                 "<=20": (False, False), "^24.1.0": (True, False), "~22.11": (False, False), "~22": (False, True), "*": (True, True),
                 ">= 20": (True, True), "18 - 22": (False, True)}
        for rng, (want24, want22) in cases.items():
            self.assertEqual((P.satisfies(v24, rng), P.satisfies(v22, rng)), (want24, want22), rng)

    def test_node_major(self):
        self.assertEqual(P.node_major(repo({".nvmrc": "20\n"}))[0], "22")
        self.assertEqual(P.node_major(repo({".nvmrc": "v24.3.0"}))[0], "24")
        self.assertEqual(P.node_major(repo({".nvmrc": "lts/iron"}))[0], "22")
        self.assertEqual(P.node_major(repo({".node-version": "lts/*"}))[0], "24")
        self.assertEqual(P.node_major(repo({"package.json": json.dumps({"engines": {"node": "^22"}})}))[0], "22")
        self.assertEqual(P.node_major(repo({"package.json": json.dumps({"engines": {"node": ">=18"}})}))[0], "24")
        self.assertEqual(P.node_major(repo({"package.json": "{}"}))[0], "24")


class PythonSelection(unittest.TestCase):
    def test_requires_python(self):
        for spec, want in ((">=3.9,<3.12", "3.11"), (">=3.10", "3.13"), ("==3.10.*", "3.10"), ("~=3.11", "3.13"),
                           (">=3.14", "3.12")):
            self.assertEqual(P.python_version(repo({"pyproject.toml": f'[project]\nrequires-python = "{spec}"\n'}))[0],
                             want, spec)
        self.assertEqual(P.python_version(repo({"setup.py": ""}))[0], "3.12")


class Plans(unittest.TestCase):
    def test_js_lockfiles(self):
        self.assertEqual(P.plan(repo({"package.json": "{}", "package-lock.json": "{}"}), DATE)["steps"],
                         [["npm", "ci", "--no-audit", "--no-fund", "--ignore-scripts"]])
        self.assertEqual(P.plan(repo({"package.json": "{}", "pnpm-lock.yaml": ""}), DATE, True)["steps"],
                         [["corepack", "pnpm", "install", "--frozen-lockfile"]])
        self.assertIn("--immutable", P.plan(repo({"package.json": "{}", "yarn.lock": "__metadata:\n"}), DATE)["steps"][0])
        self.assertIn("--frozen-lockfile", P.plan(repo({"package.json": "{}", "yarn.lock": "# yarn v1\n"}), DATE)["steps"][0])
        self.assertEqual(P.plan(repo({"package.json": "{}"}), DATE)["drop"], "no-lockfile")
        self.assertEqual(P.plan(repo({"package.json": "{}", "bun.lock": ""}), DATE)["drop"], "unsupported-package-manager")

    def test_python_plans(self):
        p = P.plan(repo({"pyproject.toml": "", "uv.lock": ""}), DATE)
        self.assertEqual(p["steps"][0][:3], ["uv", "sync", "--all-extras"])
        p = P.plan(repo({"pyproject.toml": "", "requirements-dev.txt": ""}), DATE)
        self.assertEqual(p["steps"], [["uv", "venv", "--python", "3.12", ".venv"]])
        self.assertEqual(len(p["tryInOrder"]), 3)
        self.assertTrue(all("2026-09-02T10:00:00Z" in alt for alt in p["tryInOrder"]))  # head date + 1 day
        self.assertEqual(p["tryInOrder"][0][-2:], ["-e", ".[test]"])
        self.assertEqual(P.plan(repo({"README.md": ""}), DATE)["drop"], "no-manifest")


@unittest.skipIf(os.name != "posix", "bash script")
class InstallScript(unittest.TestCase):
    def run_install(self, files, stubs, *extra):
        r = repo(files)
        bindir = Path(tempfile.mkdtemp())
        log = bindir / "calls.log"
        for name, body in stubs.items():
            p = bindir / name
            p.write_text(f'#!/usr/bin/env bash\necho "{name} $*" >> "{log}"\n{body}\n')
            p.chmod(0o755)
        env = {**os.environ, "PATH": f"{bindir}:{os.environ['PATH']}",
               "INSTALL_PLAN_PY": str(STUDY / "runner" / "install_plan.py")}
        res = subprocess.run(["bash", str(STUDY / "containers" / "install.sh"), str(r), DATE, *extra],
                             capture_output=True, text=True, env=env)
        calls = log.read_text().splitlines() if log.exists() else []
        return res, calls

    def test_npm_ci(self):
        res, calls = self.run_install({"package.json": "{}", "package-lock.json": "{}"}, {"npm": "exit 0"})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(calls, ["npm ci --no-audit --no-fund --ignore-scripts"])

    def test_drop_exit_code(self):
        res, calls = self.run_install({"package.json": "{}"}, {})
        self.assertEqual(res.returncode, 10)
        self.assertIn("drop: no-lockfile", res.stdout)

    def test_python_alternatives_first_success_wins(self):
        uv = 'case "$*" in *"[test]"*) exit 1 ;; *) exit 0 ;; esac'
        res, calls = self.run_install({"pyproject.toml": "", "requirements.txt": ""}, {"uv": uv})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(calls), 3)  # venv, .[test] fails, .[dev] succeeds; requirements never tried
        self.assertTrue(calls[2].endswith("-e .[dev]"))

    def test_failed_step_is_an_install_drop(self):
        res, _ = self.run_install({"package.json": "{}", "package-lock.json": "{}"}, {"npm": "exit 1"})
        self.assertEqual(res.returncode, 1)
        self.assertIn("drop: install", res.stdout)


class Dockerfile(unittest.TestCase):
    def test_every_input_is_pinned(self):
        text = (STUDY / "containers" / "Dockerfile").read_text()
        self.assertRegex(text, r"FROM debian:bookworm-slim@sha256:[0-9a-f]{64} AS base")
        for arg in ("NODE24_SHA256", "NODE22_SHA256", "UV_SHA256"):
            for arch in ("AMD64", "ARM64"):
                self.assertRegex(text, rf"ARG {arg}_{arch}=[0-9a-f]{{64}}")
        self.assertIn("ARG TARGETARCH", text)
        self.assertIn("sha256sum -c", text)
        self.assertIn("snapshot.debian.org", text)
        self.assertNotRegex(text, r"(?i)(token|password|secret)\s*=")
        self.assertIn("USER runner", text)


if __name__ == "__main__":
    unittest.main()
