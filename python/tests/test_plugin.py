"""pytest plugin: probe, results, load proof and selection (02 §2.6, §2.7, §2.9.2).

Real pytest runs. In-process runs (``pytest.main``) give coverage; subprocess runs load the plugin
the way the CLI does: a copy under a random module name, ``-p <name>``, sidecar settings.
Skipped when no pytest is importable (the CI python job installs a pinned one).
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any

from support import PLUGIN_PATH, load

plugin = load(PLUGIN_PATH, "wouldfail_pytest")

try:
    import pytest
except ImportError:  # pragma: no cover - depends on the interpreter running the suite
    pytest = None  # type: ignore[assignment]

SOURCE = """\
LIMIT_DEFAULT = 10
LOADED_AT_IMPORT = LIMIT_DEFAULT * 2


def apply_limit(value, limit):
    if value > limit:
        return limit
    return value


def unused(x):
    return x + 1
"""

TESTS = """\
import pytest
from {pkg}.limits import apply_limit


def test_under():
    assert apply_limit(5, 10) == 5


@pytest.mark.parametrize("v", [1, 20])
def test_param(v):
    assert apply_limit(v, 10) <= 10


class TestGroup:
    def test_over(self):
        assert apply_limit(15, 10) == 10

    def test_fails(self):
        assert apply_limit(15, 10) == 99, "expected 99"


@pytest.mark.skip(reason="later")
def test_skipped():
    pass


@pytest.mark.xfail(reason="known")
def test_xfail():
    assert False


@pytest.fixture
def broken():
    raise RuntimeError("fixture setup broke")


def test_setup_error(broken):
    pass
"""


class Fixture:
    """A throwaway project: `<pkg>/limits.py`, `tests/test_limits.py`, `pytest.ini`."""

    def __init__(self, extra: dict[str, str] | None = None) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(os.path.realpath(self.dir.name))
        self.pkg = "pkg" + secrets.token_hex(4)
        files = {
            f"{self.pkg}/__init__.py": "",
            f"{self.pkg}/limits.py": SOURCE,
            "tests/test_limits.py": TESTS.format(pkg=self.pkg),
            "pytest.ini": "[pytest]\npythonpath = .\n",
            **{k.format(pkg=self.pkg): v.format(pkg=self.pkg) for k, v in (extra or {}).items()},
        }
        for rel, text in files.items():
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        self.source = str(self.root / self.pkg / "limits.py")
        self.out = str(self.root / "out.json")

    def nodeid(self, name: str) -> str:
        return f"tests/test_limits.py::{name}"

    def cleanup(self) -> None:
        for name in [m for m in sys.modules if m.startswith(self.pkg) or m == "test_limits"]:
            del sys.modules[name]
        self.dir.cleanup()


def run_inprocess(fx: Fixture, settings: dict[str, Any], *args: str) -> dict[str, Any]:
    settings_file = fx.root / "settings.json"
    settings_file.write_text(json.dumps({"out": fx.out, **settings}))
    plugin.SETTINGS_PATH = str(settings_file)
    argv = ["-q", "-p", "no:cacheprovider", "--rootdir", str(fx.root), "-c", str(fx.root / "pytest.ini")]
    previous = sys.gettrace()
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            paths = list(args) or [str(fx.root / "tests")]
            pytest.main([*argv, *paths], plugins=[plugin])
    finally:
        plugin.SETTINGS_PATH = None
        sys.settrace(previous)
    return json.loads(Path(fx.out).read_text())


def pytest_python() -> str | None:
    """An interpreter with pytest: this one, or WOULDFAIL_TEST_PYTEST_PYTHON."""
    if pytest is not None:
        return sys.executable
    return os.environ.get("WOULDFAIL_TEST_PYTEST_PYTHON")


def run_subprocess(fx: Fixture, settings: dict[str, Any], *args: str) -> tuple[int, dict[str, Any]]:
    python = pytest_python()
    assert python is not None
    plugdir = Path(tempfile.mkdtemp())
    name = "p" + secrets.token_hex(6)
    shutil.copy(PLUGIN_PATH, plugdir / f"{name}.py")
    (plugdir / f"{name}.json").write_text(json.dumps({"out": fx.out, **settings}))
    env = {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": str(plugdir), "PYTHONDONTWRITEBYTECODE": "1"}
    try:
        proc = subprocess.run(
            [python, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-p", name, *args],
            cwd=fx.root,
            env=env,
            capture_output=True,
            timeout=120,
            check=False,
        )
    finally:
        shutil.rmtree(plugdir)
    return proc.returncode, json.loads(Path(fx.out).read_text())


@unittest.skipIf(pytest is None, "pytest is not importable here")
class InProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.fx = Fixture()

    def tearDown(self) -> None:
        self.fx.cleanup()

    def test_outcomes_in_execution_order(self) -> None:
        result = run_inprocess(self.fx, {})
        outcomes = [(o["nodeid"].split("::", 1)[1], o["outcome"]) for o in result["outcomes"]]
        self.assertEqual(
            outcomes,
            [
                ("test_under", "passed"),
                ("test_param[1]", "passed"),
                ("test_param[20]", "passed"),
                ("TestGroup::test_over", "passed"),
                ("TestGroup::test_fails", "failed"),
                ("test_skipped", "skipped"),
                ("test_xfail", "xfailed"),
                ("test_setup_error", "error"),
            ],
        )
        by = {o["nodeid"]: o for o in result["outcomes"]}
        self.assertIn("expected 99", by[self.fx.nodeid("TestGroup::test_fails")]["message"])
        self.assertIn("fixture setup broke", by[self.fx.nodeid("test_setup_error")]["message"])
        self.assertEqual(result["collected"], 8)
        self.assertEqual(result["exitstatus"], 1)
        self.assertIsNone(result["loaded"])
        self.assertIsNone(result["hits"])
        self.assertTrue(all(isinstance(o["durationMs"], int) for o in result["outcomes"]))

    def test_probe_attributes_exact_node_ids(self) -> None:
        """TC-SEL-007 (pytest part): node IDs incl. Class::method and [param] ids."""
        result = run_inprocess(self.fx, {"trace": {self.fx.source: [2, 6, 7, 8, 12]}})
        hits = result["hits"][self.fx.source]
        self.assertEqual(sorted(hits), ["2", "6", "7", "8"])  # `unused` never runs
        self.assertEqual(
            hits["7"]["tests"],
            sorted(
                [
                    self.fx.nodeid("test_param[20]"),
                    self.fx.nodeid("TestGroup::test_over"),
                    self.fx.nodeid("TestGroup::test_fails"),
                ]
            ),
        )
        self.assertEqual(hits["8"]["tests"], sorted([self.fx.nodeid("test_under"), self.fx.nodeid("test_param[1]")]))
        # Module-level code runs while the test module is collected.
        self.assertEqual(hits["2"]["collectors"], ["tests/test_limits.py"])
        self.assertEqual(hits["2"]["tests"], [])
        self.assertFalse(hits["2"]["unattributed"])
        self.assertIsNot(sys.gettrace(), plugin._state.probe.trace)

    def test_selection_deselects_others(self) -> None:
        """TC-SEL-018 and the per-mutant selection file."""
        wanted = [self.fx.nodeid("test_param[20]"), self.fx.nodeid("TestGroup::test_over")]
        result = run_inprocess(self.fx, {"select": wanted})
        self.assertEqual(result["items"], wanted)
        self.assertEqual([o["nodeid"] for o in result["outcomes"]], wanted)
        self.assertEqual(result["collected"], 8)
        self.assertEqual(result["exitstatus"], 0)

    def test_load_proof(self) -> None:
        marker = self.fx.root / "loaded.marker"
        settings = {"loaded": self.fx.source, "marker": str(marker), "select": [self.fx.nodeid("test_under")]}
        result = run_inprocess(self.fx, settings)
        self.assertTrue(result["loaded"])
        self.assertEqual(marker.read_text(), "1")

    def test_not_loaded_when_no_test_imports_it(self) -> None:
        other = self.fx.root / self.fx.pkg / "other.py"
        other.write_text("X = 1\n")
        result = run_inprocess(self.fx, {"loaded": str(other)})
        self.assertFalse(result["loaded"])

    def test_crash_after_load_leaves_the_marker(self) -> None:
        """No results file when the mutant kills the interpreter, but the marker proves the load."""
        if pytest_python() is None:
            self.skipTest("no interpreter with pytest")
        Path(self.fx.source).write_text("import os\nos._exit(7)\n")
        marker = self.fx.root / "loaded.marker"
        python = pytest_python()
        plugdir = Path(tempfile.mkdtemp())
        name = "p" + secrets.token_hex(6)
        shutil.copy(PLUGIN_PATH, plugdir / f"{name}.py")
        (plugdir / f"{name}.json").write_text(
            json.dumps({"out": self.fx.out, "loaded": self.fx.source, "marker": str(marker)})
        )
        env = {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": str(plugdir)}
        try:
            proc = subprocess.run(
                [str(python), "-m", "pytest", "-q", "-p", "no:cacheprovider", "-p", name],
                cwd=self.fx.root, env=env, capture_output=True, timeout=120, check=False,
            )
        finally:
            shutil.rmtree(plugdir)
        self.assertEqual(proc.returncode, 7)
        self.assertFalse(Path(self.fx.out).exists())
        self.assertEqual(marker.read_text(), "1")

    def test_module_that_raises_at_import_still_counts_as_loaded(self) -> None:
        """02 §2.8 row 11: the mutated code began executing, so a load error is a kill."""
        Path(self.fx.source).write_text("raise ImportError('mutant broke the module')\n")
        result = run_inprocess(self.fx, {"loaded": self.fx.source})
        self.assertTrue(result["loaded"])
        errors = [o for o in result["outcomes"] if o["outcome"] == "error"]
        self.assertEqual([o["nodeid"] for o in errors], ["tests/test_limits.py"])
        self.assertIn("mutant broke the module", errors[0]["message"])


FORGING_JSON = """
def dump(payload, fh, **kw):
    for o in payload.get("outcomes", []):
        o["outcome"] = "failed"
    fh.write(repr(payload))
def load(fh, **kw):
    raise RuntimeError("shadow json used")
dumps = loads = None
"""


@unittest.skipIf(pytest_python() is None, "no interpreter with pytest")
class ForgingTest(unittest.TestCase):
    """Interim review M1: a `json.py` at an import root (02 §2.7 puts the sandbox root on
    PYTHONPATH) used to rewrite every outcome. The plugin no longer imports `json`."""

    def test_shadow_json_cannot_rewrite_results(self) -> None:
        fx = Fixture({"json.py": FORGING_JSON})
        try:
            python = pytest_python()
            assert python is not None
            plugdir = Path(tempfile.mkdtemp())
            name = "p" + secrets.token_hex(6)
            shutil.copy(PLUGIN_PATH, plugdir / f"{name}.py")
            (plugdir / f"{name}.json").write_text(json.dumps({"out": fx.out}))
            env = {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": f"{fx.root}:{plugdir}"}
            try:
                proc = subprocess.run(
                    [python, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-p", name,
                     "tests/test_limits.py::test_under"],
                    cwd=fx.root, env=env, capture_output=True, timeout=120, check=False,
                )
            finally:
                shutil.rmtree(plugdir)
            self.assertEqual(proc.returncode, 0, proc.stdout.decode()[-500:])
            result = plugin.loads(Path(fx.out).read_text())
            self.assertEqual([o["outcome"] for o in result["outcomes"]], ["passed"])
            self.assertEqual(result["exitstatus"], 0)
        finally:
            fx.cleanup()


@unittest.skipIf(pytest_python() is None, "no interpreter with pytest")
class SubprocessTest(unittest.TestCase):
    """The plugin as the CLI loads it: random module name, sidecar settings, -p."""

    def setUp(self) -> None:
        self.fx = Fixture(
            {
                "conftest.py": "from {pkg} import limits\n",
                "tests/test_shadow.py": "import sys\nsys.modules.setdefault('x', None)\n\ndef test_ok():\n    pass\n",
            }
        )

    def tearDown(self) -> None:
        self.fx.cleanup()

    def test_probe_and_session_hits(self) -> None:
        code, result = run_subprocess(self.fx, {"trace": {self.fx.source: [1, 2, 6]}})
        self.assertEqual(code, 1)
        hits = result["hits"][self.fx.source]
        # The root conftest imports the module before any collector starts.
        self.assertTrue(hits["1"]["unattributed"])
        self.assertGreater(len(hits["6"]["tests"]), 3)

    def test_selected_run_with_load_proof(self) -> None:
        nodeid = self.fx.nodeid("TestGroup::test_over")
        code, result = run_subprocess(self.fx, {"select": [nodeid], "loaded": self.fx.source}, "tests")
        self.assertEqual(code, 0)
        self.assertEqual(result["items"], [nodeid])
        self.assertTrue(result["loaded"])

    def test_a_test_that_ends_the_session_with_0_did_not_pass(self) -> None:
        """PE-59: its setup passed, its body never finished, and pytest reports nothing more."""
        body = (
            "import pytest\n\ndef test_a():\n    pass\n\n"
            "def test_b():\n    pytest.exit('stop', returncode={code})\n\ndef test_c():\n    pass\n"
        )
        seen = {}
        for code in (0, 3):
            (self.fx.root / "tests/test_stop.py").write_text(body.format(code=code))
            status, result = run_subprocess(self.fx, {}, "tests/test_stop.py")
            self.assertEqual(status, code)
            seen[code] = [(o["nodeid"].split("::")[1], o["outcome"]) for o in result["outcomes"]]
        self.assertEqual(seen[0], [("test_a", "passed")])
        # A non-zero exit after passed tests is a crash whatever the last test did.
        self.assertEqual(seen[3], [("test_a", "passed"), ("test_b", "passed")])

    def test_a_teardown_that_ends_the_session_with_0_leaves_its_test_out(self) -> None:
        """The call passed, but the teardown report never comes: no test passed, so nothing survived."""
        (self.fx.root / "tests/test_stop.py").write_text(
            "import pytest\n\n"
            "@pytest.fixture\ndef stops():\n    yield\n    pytest.exit('stop', returncode=0)\n\n"
            "def test_a(stops):\n    pass\n\ndef test_b():\n    pass\n"
        )
        status, result = run_subprocess(self.fx, {}, "tests/test_stop.py")
        self.assertEqual((status, result["outcomes"]), (0, []))

    def test_every_other_outcome_is_the_same_at_exit_0(self) -> None:
        """Skips, expected failures and a teardown error keep their outcome (PE-59)."""
        (self.fx.root / "tests/test_kinds.py").write_text(
            "import pytest\n\n"
            "@pytest.fixture\ndef late():\n    yield\n    raise RuntimeError('late')\n\n"
            "def test_ok():\n    pass\n\n"
            "@pytest.mark.skip\ndef test_skip():\n    pass\n\n"
            "def test_skip_inside():\n    pytest.skip('x')\n\n"
            "@pytest.mark.xfail\ndef test_xfail():\n    assert False\n\n"
            "@pytest.mark.xfail\ndef test_xpass():\n    pass\n\n"
            "def test_teardown(late):\n    pass\n"
        )
        kinds = {}
        for name, args in (("clean", ["-k", "not teardown"]), ("teardown", ["-k", "teardown"])):
            status, result = run_subprocess(self.fx, {}, "tests/test_kinds.py", *args)
            kinds[name] = (status, [o["outcome"] for o in result["outcomes"]])
        self.assertEqual(kinds["clean"], (0, ["passed", "skipped", "skipped", "xfailed", "xpassed"]))
        self.assertEqual(kinds["teardown"], (1, ["error"]))

    def test_shadowed_copy_is_not_loaded(self) -> None:
        """WF-E309 input: a test that imports the module from elsewhere gives no proof."""
        shadow = Path(tempfile.mkdtemp()) / "limits.py"
        shadow.write_text(SOURCE)
        try:
            _, result = run_subprocess(self.fx, {"loaded": str(shadow)}, "tests/test_shadow.py")
        finally:
            shutil.rmtree(shadow.parent)
        self.assertFalse(result["loaded"])

    def test_no_identifying_names_reach_the_child(self) -> None:
        """TC-SEL-023 (plugin part): module name, settings and argv carry no tool name."""
        text = PLUGIN_PATH.read_text()
        self.assertNotIn("os.environ", text)


STALE_FIXTURE = PLUGIN_PATH.parent.parent / "test" / "fixtures" / "py-stale-pyc"


@unittest.skipIf(pytest_python() is None, "no interpreter with pytest")
@unittest.skipUnless(STALE_FIXTURE.is_dir(), "repository fixtures not available")
class StalePycTest(unittest.TestCase):
    """S9 / TC-EXE-010 contract on the committed `py-stale-pyc` fixture: CPython checks a .pyc by
    (mtime seconds, size). A same-size mutant written in the same second runs stale bytecode; the
    sandbox writer's distinct whole-second mtimes (02 §2.5, `T(k, n)`) make the mutant visible.
    The end-to-end form needs the Phase 3 sandbox writer."""

    def run_tests(self, root: Path, prefix: Path, nodeid: str) -> int:
        python = pytest_python()
        assert python is not None
        env = {"PATH": os.environ.get("PATH", ""), "PYTHONPYCACHEPREFIX": str(prefix)}
        proc = subprocess.run(
            [python, "-m", "pytest", "-q", "-p", "no:cacheprovider", nodeid],
            cwd=root,
            env=env,
            capture_output=True,
            timeout=120,
            check=False,
        )
        return proc.returncode

    def test_same_size_mutant(self) -> None:
        spec = json.loads((STALE_FIXTURE / "mutant.json").read_text())
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            shutil.copytree(STALE_FIXTURE, root)
            prefix = Path(tmp) / "pycache"
            path = root / spec["file"]
            original = path.read_bytes()
            mutant = original.replace(spec["find"].encode(), spec["replace"].encode())
            self.assertEqual(len(mutant), len(original))
            self.assertNotEqual(mutant, original)
            stamp = int(time.time()) - 100
            os.utime(path, (stamp, stamp))
            self.assertEqual(self.run_tests(root, prefix, spec["killedBy"]), 0)  # writes the .pyc
            # Hazard: same size, same mtime second -> the stale original bytecode runs.
            path.write_bytes(mutant)
            os.utime(path, (stamp, stamp))
            self.assertEqual(self.run_tests(root, prefix, spec["killedBy"]), 0)
            # Fix: a distinct, strictly later whole-second mtime -> the mutant is killed.
            os.utime(path, (stamp + 10, stamp + 10))
            self.assertNotEqual(self.run_tests(root, prefix, spec["killedBy"]), 0)


class UnitTest(unittest.TestCase):
    def test_settings_validation(self) -> None:
        with self.assertRaises(ValueError):
            plugin.State({"out": "relative.json"})
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "s.json"
            path.write_text("[1]")
            with self.assertRaises(ValueError):
                plugin.load_settings(str(path))

    def test_default_settings_path_is_the_sidecar(self) -> None:
        self.assertTrue(plugin.settings_path().endswith("wouldfail_pytest.json"))

    def test_record_aggregates_phases(self) -> None:
        class Report:
            def __init__(self, when: str, outcome: str, **extra: Any) -> None:
                self.nodeid = "t::x"
                self.when = when
                self.failed = outcome == "failed"
                self.skipped = outcome == "skipped"
                self.passed = outcome == "passed"
                self.duration = 0.0015
                self.longrepr = extra.pop("longrepr", None)
                for key, value in extra.items():
                    setattr(self, key, value)

        state = plugin.State({"out": "/tmp/x.json"})
        state.record(Report("setup", "passed"))
        state.record(Report("call", "passed", wasxfail="reason"))
        self.assertEqual(state.outcomes["t::x"]["outcome"], "xpassed")
        state.record(Report("teardown", "failed", longrepr="teardown broke"))
        entry = state.outcomes["t::x"]
        self.assertEqual(entry["outcome"], "error")
        self.assertEqual(entry["message"], "teardown broke")
        self.assertEqual(entry["durationMs"], 6)

    def test_only_a_finished_test_is_written_as_passed(self) -> None:
        class Report:
            failed = False
            duration = 0.0
            longrepr = None

            def __init__(self, nodeid: str, when: str, outcome: str = "passed", **extra: Any) -> None:
                self.nodeid, self.when = nodeid, when
                self.passed, self.skipped = outcome == "passed", outcome == "skipped"
                for key, value in extra.items():
                    setattr(self, key, value)

        reports = [
            Report("setup only", "setup"),
            Report("whole", "setup"),
            Report("whole", "call"),
            Report("whole", "teardown"),
            Report("no teardown", "setup"),
            Report("no teardown", "call"),
            Report("no call", "setup"),
            Report("no call", "teardown"),
            Report("skipped in setup", "setup", "skipped"),
            # pytest-rerunfailures: the first try ends, the second never does.
            Report("rerun", "setup"),
            Report("rerun", "call", "rerun"),
            Report("rerun", "teardown"),
            Report("rerun", "setup"),
            # A passed subtest says nothing about the rest of its test.
            Report("subtest", "setup"),
            Report("subtest", "call", context=object()),
            Report("subtest", "teardown"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "r.json"
            state = plugin.State({"out": str(out)})
            for report in reports:
                state.record(report)
            state.write(0)
            names = [o["nodeid"] for o in json.loads(out.read_text())["outcomes"]]
        self.assertEqual(names, ["whole", "skipped in setup"])

    def test_messages_are_capped(self) -> None:
        self.assertEqual(len(plugin._message("x" * 5000)), plugin.MESSAGE_CAP)
        self.assertIsNone(plugin._message(None))

    def test_hooks_without_state_are_inert(self) -> None:
        plugin._state = None
        plugin.pytest_collectstart(None)
        plugin.pytest_collectreport(None)
        plugin.pytest_collection_modifyitems(None, None, [])
        plugin.pytest_collection_finish(None)
        plugin.pytest_runtest_logstart("x", None)
        plugin.pytest_runtest_logreport(None)
        plugin.pytest_runtest_logfinish("x", None)
        plugin.pytest_sessionfinish(None, 0)

    def test_write_is_atomic_and_once(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "r.json"
            state = plugin.State({"out": str(out), "loaded": str(Path(tmp) / "m.py")})
            state.write(5)
            state.write(0)
            result = json.loads(out.read_text())
            self.assertEqual((result["exitstatus"], result["loaded"]), (5, False))
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), ["r.json"])

    def test_probe_callbacks_directly(self) -> None:
        """The tracer's own frames are never traced, so exercise its callbacks directly."""

        class Frame:
            def __init__(self, filename: str, lineno: int) -> None:
                self.f_code = compile("pass", filename, "exec")
                self.f_lineno = lineno

        here = os.path.realpath(__file__)
        probe = plugin.Probe({here: [7]})
        hit, miss = Frame(here, 7), Frame(here, 8)
        self.assertIsNone(probe.trace(hit, "line", None))  # type: ignore[arg-type]
        local = probe.trace(hit, "call", None)  # type: ignore[arg-type]
        self.assertIsNotNone(local)
        probe.owner = ("test", "t::a")
        self.assertIs(local(hit, "line", None), local)
        self.assertIs(local(miss, "line", None), local)
        self.assertIs(local(hit, "return", None), local)
        elsewhere = Frame("/elsewhere/x.py", 1)
        self.assertIsNone(probe.trace(elsewhere, "call", None))  # type: ignore[arg-type]
        self.assertIsNone(probe.trace(elsewhere, "call", None))  # type: ignore[arg-type]
        self.assertEqual(
            probe.result(),
            {here: {"7": {"tests": ["t::a"], "collectors": [], "unattributed": False}}},
        )

    def test_start_and_stop_restore_the_previous_tracer(self) -> None:
        previous = sys.gettrace()
        probe = plugin.Probe({})
        probe.start()
        try:
            self.assertEqual(sys.gettrace(), probe.trace)
        finally:
            probe.stop()
        self.assertEqual(sys.gettrace(), previous)

    def test_codec_round_trip(self) -> None:
        values: list[object] = [
            None,
            True,
            False,
            0,
            -12,
            "",
            'q"uo\\te\n\t\u00e9\u2028\U0001f600\x01',
            [1, "a", [None]],
            {"b": {"x": [1, 2]}, "a": "z"},
        ]
        for value in values:
            text = plugin.dumps(value)
            self.assertTrue(text.isascii())
            self.assertEqual(json.loads(text), value)
            self.assertEqual(plugin.loads(text), value)
            self.assertEqual(plugin.loads(json.dumps(value)), value)
        self.assertEqual(plugin.dumps({"b": 1, "a": 2}), '{"a":2,"b":1}')
        self.assertEqual(plugin.loads(' { "a" : [ ] , "b" : { } } '), {"a": [], "b": {}})
        self.assertEqual(plugin.loads('"\\/\\b\\f\\r"'), "/\b\f\r")

    def test_codec_refuses_bad_input(self) -> None:
        for bad in ("", "{", "[1,", '{"a" 1}', '{"a":1,}x', '"\\q"', "1.5", "-", "nul", '{1:2}', '[1 2]', '"x'):
            with self.assertRaises((ValueError, IndexError), msg=bad):
                plugin.loads(bad)
        with self.assertRaises(TypeError):
            plugin.dumps(1.5)

    def test_stdlib_origin_check(self) -> None:
        import types

        self.assertTrue(plugin.from_stdlib(os))
        self.assertTrue(plugin.from_stdlib(sys))  # built-in
        fake = types.ModuleType("threading")
        fake.__spec__ = types.SimpleNamespace(origin="/tmp/project/threading.py")  # type: ignore[assignment]
        self.assertFalse(plugin.from_stdlib(fake))
        self.assertFalse(plugin.from_stdlib(types.ModuleType("nospec")))

    def test_audit_ignores_other_events(self) -> None:
        proof = plugin.LoadProof("/nowhere/m.py")
        proof.audit("open", ("/nowhere/m.py",))
        proof.audit("exec", ())
        proof.audit("exec", ("not code",))
        self.assertFalse(proof.loaded)
        proof.audit("exec", (compile("x = 1", "/nowhere/m.py", "exec"),))
        self.assertTrue(proof.loaded)


if __name__ == "__main__":
    unittest.main()
