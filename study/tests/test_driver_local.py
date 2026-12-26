"""No-container mode (OD-2): the driver with a fake local runner, LocalRunner itself, and the idle gate."""
import os
import re
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / "runner"), str(HERE.parent / "harvest"), str(HERE)]
import driver as D  # noqa: E402
from test_driver import Base, FakeRunner  # noqa: E402

DARWIN = sys.platform == "darwin" and Path("/usr/bin/sandbox-exec").exists()


class LocalModeDriver(Base):
    def test_commands_use_host_paths_and_no_container(self):
        runner = FakeRunner(self.w, kind="local")
        self.driver(runner).run(self.w.cands, self.w.controls)
        recs = [r for r in self.records() if not r.get("dropped")]
        self.assertTrue(recs)
        self.assertTrue(all(r["manifest"]["runner"] == "local" for r in recs))
        installs = [c for c in runner.calls if c[1] == "install"]
        work = str(self.root / "work")
        for key, _, args in installs:
            self.assertEqual(args[0], "bash")
            self.assertTrue(args[1].endswith("study/containers/install.sh"))
            self.assertEqual(args[2], f"{work}/{key}/repo")
        for key, tag, args in [c for c in runner.calls if c[1] in "anb"]:
            script = args[-1]
            self.assertNotIn("/work/repo", script.replace(work, ""))  # no container paths left
            self.assertIn(f"{work}/{key}/.wf-tool", script)
            self.assertIn(str(self.tool.parent), script)
            self.assertTrue(re.search(rf"> '?{re.escape(work)}/{key}/out/{tag}\.json'?$", script), script)

    def test_images_are_not_needed_in_local_mode(self):
        d = D.Driver(self.root / "res", self.root / "work", FakeRunner(self.w, kind="local"), self.w.github(), self.tool,
                     None, 77, clone_url=f"file://{self.w.root}/remotes/{{repo}}", clock=lambda: 1_790_000_000.0)
        d.run(self.w.cands, self.w.controls)
        self.assertTrue(any(not r.get("dropped") for r in d.journal.records))


class IdleGate(Base):
    def gated(self, start, window=None, loads=None, until=D.UNTIL):
        t = {"now": start}
        load_seq = list(loads or [])
        sleeps = []

        def sleep(s):
            sleeps.append(s)
            t["now"] += s

        def loadavg():
            return (load_seq.pop(0) if load_seq else 0.5, 0, 0)
        runner = FakeRunner(self.w)
        d = D.Driver(self.root / "res", self.root / "work", runner, self.w.github(), self.tool,
                     {"node": "n", "python": "p"}, 77, clone_url=f"file://{self.w.root}/remotes/{{repo}}",
                     clock=lambda: t["now"], window=window, max_load=2.0 if loads else None, sleep=sleep,
                     loadavg=loadavg, until=until)
        d.run(self.w.cands, self.w.controls)
        return runner, sleeps

    def test_window_waits_until_it_opens(self):
        two_pm = datetime(2026, 12, 28, 14, 0).timestamp()  # local time, whatever the machine's zone
        runner, sleeps = self.gated(two_pm, window="22:00-08:00")
        self.assertEqual(len(sleeps), 8 * 60)  # 14:00 -> 22:00 in 60 s steps, then runs without waiting
        self.assertTrue(runner.calls)

    def test_inside_the_window_no_wait(self):
        runner, sleeps = self.gated(datetime(2026, 12, 28, 23, 30).timestamp(), window="22:00-08:00")
        self.assertEqual(sleeps, [])
        self.assertTrue(runner.calls)

    def test_load_ceiling(self):
        runner, sleeps = self.gated(datetime(2026, 12, 28, 23, 30).timestamp(), loads=[5.0, 4.0, 3.0])
        self.assertEqual(len(sleeps), 3)
        self.assertTrue(runner.calls)

    def test_deadline_while_waiting_stops_cleanly(self):
        start = datetime(2027, 1, 3, 12, 0).timestamp()
        until = datetime.utcfromtimestamp(start + 3600).strftime("%Y-%m-%dT%H:%M:%SZ")
        runner, sleeps = self.gated(start, window="02:00-03:00", until=until)
        self.assertEqual(runner.calls, [])
        self.assertFalse((self.root / "res" / "prs.jsonl").exists())

    def test_bad_window(self):
        with self.assertRaises(SystemExit):
            D.parse_window("10pm-8am")
        self.assertEqual(D.parse_window("22:00-08:00"), (1320, 480))


class LocalRunnerUnit(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.wd = Path(self.tmp.name) / "pr"
        self.wd.mkdir()
        self.tc = Path(self.tmp.name) / "toolchain"

    def tearDown(self):
        self.tmp.cleanup()

    def test_environment_is_built_from_scratch(self):
        os.environ["GITHUB_TOKEN"] = "secret-token"
        try:
            r = D.LocalRunner(self.tc).run(None, {}, ["bash", "-c", "env"], network=True, timeout=30, wd=self.wd)
        finally:
            del os.environ["GITHUB_TOKEN"]
        env = dict(line.split("=", 1) for line in r.out.splitlines() if "=" in line)
        self.assertNotIn("GITHUB_TOKEN", env)
        self.assertNotIn("secret-token", r.out)
        self.assertEqual(env["HOME"], str(self.wd / "home"))
        self.assertTrue(env["PATH"].startswith(str(self.tc / "node24" / "bin")))
        self.assertEqual(env["NODE22_BIN"], str(self.tc / "node22" / "bin"))
        self.assertEqual(env["UV_PYTHON_DOWNLOADS"], "never")
        self.assertEqual(env["UV_PYTHON_PREFERENCE"], "only-managed")

    def test_offline_needs_isolation(self):
        r = D.LocalRunner(self.tc, sandbox_exec="/nonexistent/sandbox-exec")
        with self.assertRaises(D.InfraError):
            r.run(None, {}, ["true"], network=False, timeout=10, wd=self.wd)
        r2 = D.LocalRunner(self.tc, sandbox_exec="/nonexistent/sandbox-exec", allow_unisolated=True)
        self.assertEqual(r2.run(None, {}, ["true"], network=False, timeout=10, wd=self.wd).rc, 0)

    @unittest.skipUnless(DARWIN, "macOS sandbox-exec")
    def test_offline_runs_are_sandboxed_but_loopback_works(self):
        r = D.LocalRunner(self.tc)
        self.assertEqual(r.command(["x"], False, self.wd)[:2], ["/usr/bin/sandbox-exec", "-f"])
        code = ("import socket; s=socket.socket(); s.bind(('127.0.0.1',0)); s.listen(1); "
                "c=socket.create_connection(s.getsockname(), timeout=2); print('loopback ok')")
        res = r.run(None, {}, ["/usr/bin/python3", "-c", code], network=False, timeout=30, wd=self.wd)
        self.assertEqual(res.rc, 0, res.err)
        self.assertIn("loopback ok", res.out)

    def test_timeout_kills_the_process_group(self):
        t0 = time.time()
        res = D.LocalRunner(self.tc).run(None, {}, ["bash", "-c", "sleep 30 & sleep 30"], network=True, timeout=1,
                                         wd=self.wd)
        self.assertTrue(res.timed_out)
        self.assertLess(time.time() - t0, 10)


class Od9Defaults(unittest.TestCase):
    def test_quotas_are_the_registered_sample(self):
        sys.path.insert(0, str(HERE.parent / "harvest"))
        import studylib as S
        self.assertEqual(S.QUOTAS, {"claude": 45, "copilot": 45, "codex": 30, "other": 30})
        self.assertEqual((sum(S.QUOTAS.values()), S.CONTROL_QUOTA, S.SECONDARY_QUOTA), (150, 60, 30))

    def test_cli_defaults_are_local_overnight_with_load_gate(self):
        seen = {}
        real = D.Driver

        class Spy(real):
            def __init__(self, *a, **kw):
                seen.update(kw, runner=a[2])
                super().__init__(*a, **kw)
        D.Driver = Spy
        try:
            with tempfile.TemporaryDirectory() as tmp:
                for name in ("c.jsonl", "k.jsonl"):
                    Path(tmp, name).write_text("")
                import contextlib
                import io
                with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
                    D.main(["--candidates", f"{tmp}/c.jsonl", "--controls", f"{tmp}/k.jsonl", "--study-randomness", "ab",
                            "--tool", "x.tgz", "--work", f"{tmp}/w", "--results", f"{tmp}/r", "--dry-run"])
        finally:
            D.Driver = real
        self.assertIsInstance(seen["runner"], D.LocalRunner)
        self.assertEqual(seen["runner"].toolchain, Path.home() / "wf-study-toolchain")
        self.assertEqual((seen["window"], seen["max_load"]), ("22:00-08:00", 2.0))


class Toolchain(unittest.TestCase):
    def test_linux_pins_match_the_dockerfile(self):
        tc = (HERE.parent / "runner" / "toolchain.sh").read_text()
        dock = (HERE.parent / "containers" / "Dockerfile").read_text()
        for name in ("NODE24", "NODE22", "UV"):
            linux = re.search(rf"Linux-x86_64\)(.*?);;", tc, re.S).group(1)
            want = re.search(rf"{name}_SHA=([0-9a-f]{{64}})", linux).group(1)
            self.assertIn(f"{name}_SHA256_AMD64={want}", dock)
        self.assertIn("UV_VERSION=0.13.14", tc)
        self.assertIn("--python-preference only-managed", tc)
        self.assertIn('UV_PYTHON_BIN_DIR="$DIR/bin"', tc)
        self.assertIn("ARG UV=0.13.14", dock)


if __name__ == "__main__":
    unittest.main()
