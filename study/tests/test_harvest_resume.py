"""Harvest checkpoint and resume: an interrupted run, resumed, gives the same frame as an uninterrupted one."""
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "harvest"))
sys.path.insert(0, str(HERE))

import harvest  # noqa: E402
import studylib as S  # noqa: E402
from test_harvest import FakeGitHub, repo_meta, world_pr  # noqa: E402

SEED = 1234
HOURS = 12


def world():
    """Agent PRs spread over the first HOURS drawn hours: 2 repos x 3 PRs per hour, some filtered out."""
    order = S.hour_order(SEED)[:HOURS]
    prs, hits, repos = {}, {}, {}
    for idx, hour in enumerate(order):
        t = S.fmt_ts(S.hour_bounds(hour)[0])[:14] + "30:00Z"
        keys = []
        for r in range(2):
            repo = f"org{r}/p{idx % 3}"
            repos[repo] = repo_meta(repo, stars=50 if r == 1 and idx % 4 == 0 else 500)
            for j in range(3):
                n = idx * 10 + r * 3 + j
                prs[f"{repo}#{n}"] = world_pr(n, "devin-ai-integration[bot]", merged=t, tests=j != 2, src_lines=20 + j)
                keys.append(f"{repo}#{n}")
        hits[("author:app/devin-ai-integration", hour)] = keys
        hits[("author:app/cursor", hour)] = keys[:1]  # duplicates across queries
    return hits, prs, repos


class Killed(Exception):
    pass


class DyingGitHub(FakeGitHub):
    def __init__(self, *a, die_after):
        super().__init__(*a)
        self.die_after = die_after

    def search_issues(self, q, page=1):
        if self.calls >= self.die_after:
            raise Killed()
        return super().search_issues(q, page)


def run(gh, checkpoint=None):
    old = S.QUOTAS["other"]
    S.QUOTAS["other"] = 8  # pool target 24 primary: reached part-way through the 12 hours
    try:
        return harvest.build_frame(gh, SEED, ["other"], ["Python", "TypeScript"], HOURS, set(), checkpoint=checkpoint)
    finally:
        S.QUOTAS["other"] = old


class Resume(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ckpt = Path(self.tmp.name) / "harvest.checkpoint.jsonl"

    def tearDown(self):
        self.tmp.cleanup()

    def test_uninterrupted_baseline_is_nontrivial(self):
        cands, funnel = run(FakeGitHub(*world()))
        self.assertGreater(len(cands), 10)
        self.assertGreater(funnel["other"]["duplicate"], 0)
        self.assertLess(funnel["other"]["hours-drawn"], HOURS)  # stopped early on the pool target

    def test_resume_after_an_exception_at_every_point(self):
        want = run(FakeGitHub(*world()))
        total_calls = FakeGitHub(*world())
        run(total_calls)
        for die_after in range(1, total_calls.calls, 7):
            with self.subTest(die_after=die_after):
                if self.ckpt.exists():
                    self.ckpt.unlink()
                with self.assertRaises(Killed):
                    run(DyingGitHub(*world(), die_after=die_after), self.ckpt)
                got = run(FakeGitHub(*world()), self.ckpt)
                self.assertEqual(got, want)

    def test_resume_twice_and_rerun_after_completion(self):
        want = run(FakeGitHub(*world()))
        for die_after in (10, 30):
            try:
                run(DyingGitHub(*world(), die_after=die_after), self.ckpt)
            except Killed:
                pass
        fresh = FakeGitHub(*world())
        self.assertEqual(run(fresh, self.ckpt), want)
        again = FakeGitHub(*world())
        self.assertEqual(run(again, self.ckpt), want)
        self.assertEqual(again.calls, 0)  # a finished journal replays without touching GitHub

    def test_torn_last_line_and_wrong_parameters(self):
        want = run(FakeGitHub(*world()))
        with self.assertRaises(Killed):
            run(DyingGitHub(*world(), die_after=25), self.ckpt)
        with self.ckpt.open("a") as f:
            f.write('{"stratum": "other", "n": 99, "hou')  # killed mid-write
        self.assertEqual(run(FakeGitHub(*world()), self.ckpt), want)
        with self.assertRaises(SystemExit):
            harvest.build_frame(FakeGitHub(*world()), SEED + 1, ["other"], ["Python"], HOURS, set(), checkpoint=self.ckpt)

    def test_dry_run_frame_writes_nothing(self):
        import contextlib
        import io
        fake = FakeGitHub(*world())
        orig = (harvest.client, harvest.dev_repos)
        harvest.client, harvest.dev_repos = (lambda args: fake), (lambda: set())
        cwd = os.getcwd()
        os.chdir(self.tmp.name)
        try:
            with contextlib.redirect_stdout(io.StringIO()) as out:
                harvest.main(["frame", "--dry-run", "--randomness", "ab", "--max-hours", "2", "--strata", "other",
                              "--languages", "Python"])
        finally:
            os.chdir(cwd)
            harvest.client, harvest.dev_repos = orig
        self.assertTrue(json.loads(out.getvalue())["dryRun"])
        self.assertEqual(os.listdir(self.tmp.name), [])

    def test_sigkill_mid_harvest_then_resume(self):
        """A real SIGKILL of a harvest process, then a resume in this process."""
        want = run(FakeGitHub(*world()))
        child = f"""
import sys, time
sys.dont_write_bytecode = True
sys.path[:0] = [{str(HERE.parent / 'harvest')!r}, {str(HERE)!r}]
import test_harvest_resume as T
class Slow(T.FakeGitHub):
    def search_issues(self, q, page=1):
        time.sleep(0.02)
        return super().search_issues(q, page)
T.run(Slow(*T.world()), {str(self.ckpt)!r})
print("finished")
"""
        p = subprocess.Popen([sys.executable, "-I", "-c", child], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        deadline = time.time() + 60
        while time.time() < deadline:
            n = len(self.ckpt.read_text().splitlines()) if self.ckpt.exists() else 0
            if n >= 3 or p.poll() is not None:  # header + 2 hours journalled
                break
            time.sleep(0.01)
        os.kill(p.pid, signal.SIGKILL)
        out, err = p.communicate()
        self.assertNotIn(b"finished", out, err.decode())
        self.assertEqual(p.returncode, -signal.SIGKILL)
        self.assertGreaterEqual(len(self.ckpt.read_text().splitlines()), 3)
        self.assertEqual(run(FakeGitHub(*world()), self.ckpt), want)


if __name__ == "__main__":
    unittest.main()
