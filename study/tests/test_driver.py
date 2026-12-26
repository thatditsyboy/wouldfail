"""Tests for study/runner/driver.py with local git "remotes", a fake container runner and a fake GitHub."""
import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / "runner"), str(HERE.parent / "harvest"), str(HERE)]
import driver as D  # noqa: E402
import studylib as S  # noqa: E402
from test_harvest import FakeGitHub, repo_meta  # noqa: E402

ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x.invalid", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@x.invalid", "GIT_AUTHOR_DATE": "2026-09-01T10:00:00Z",
       "GIT_COMMITTER_DATE": "2026-09-01T10:00:00Z"}
CLOCK = 1_790_000_000.0  # 2026-09-21, before the deadline


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, env=ENV).stdout.decode().strip()


class World:
    """Local repos standing in for GitHub: o/r1 and o/r2, each PR as refs/pull/N/head off main."""

    def __init__(self, root):
        self.root = Path(root)
        self.base = {}
        self.cands, self.controls, self.gh_prs = [], [], {}
        for repo, lockfile in (("o/r1", True), ("o/r2", True)):
            d = self.remote(repo)
            d.mkdir(parents=True)
            git(d, "init", "-q", "-b", "main")
            files = {"package.json": "{}", "src/a.ts": "export const a = 1;\n", "test/a.test.ts": "base test\n"}
            if lockfile:
                files["package-lock.json"] = "{}"
            for p, t in files.items():
                (d / p).parent.mkdir(parents=True, exist_ok=True)
                (d / p).write_text(t)
            git(d, "add", "-A")
            git(d, "commit", "-q", "-m", "base")
            self.base[repo] = git(d, "rev-parse", "HEAD")

    def remote(self, repo):
        return self.root / "remotes" / repo

    def pr(self, repo, number, *, lockfile=True, marker=None):
        d = self.remote(repo)
        git(d, "checkout", "-q", "-b", f"pr{number}", self.base[repo])
        (d / "src/a.ts").write_text(f"export const a = {number};\n")
        (d / "test/a.test.ts").write_text(f"pr test {number}\n")
        if not lockfile:
            git(d, "rm", "-q", "package-lock.json")
        git(d, "add", "-A")
        git(d, "commit", "-q", "-m", f"pr {number}" + (f"\n\n{marker}" if marker else ""))
        head = git(d, "rev-parse", "HEAD")
        git(d, "update-ref", f"refs/pull/{number}/head", head)
        git(d, "checkout", "-q", "main")
        return head

    def agent(self, repo, number, stratum, **kw):
        head = self.pr(repo, number, **kw)
        self.cands.append({"key": f"{repo}#{number}", "repo": repo, "number": number, "stratum": stratum,
                           "kind": kw.get("kind", "primary"), "agent": stratum, "agentCommitShare": 1.0,
                           "mergedAt": "2026-09-01T10:00:00Z", "baseSha": self.base[repo], "headSha": head,
                           "sourceLines": 10, "stars": 500, "language": "TypeScript"})

    def control(self, repo, number, marker=None, merged="2026-09-02T10:00:00Z"):
        head = self.pr(repo, number, marker=marker)
        self.controls.append({"key": f"{repo}#{number}", "repo": repo, "number": number, "mergedAt": merged})
        self.gh_prs[f"{repo}#{number}"] = {
            "pr": {"number": number, "user": {"login": "bob"}, "head": {"ref": f"pr{number}", "sha": head},
                   "base": {"ref": "main", "sha": self.base[repo]}, "body": "", "title": "t", "merged_at": merged,
                   "merge_commit_sha": None},
            "commits": [{"commit": {"message": f"pr {number}" + (f"\n\n{marker}" if marker else "")}}],
            "files": [{"filename": "src/a.ts", "additions": 9, "deletions": 1, "status": "modified"},
                      {"filename": "test/a.test.ts", "additions": 1, "deletions": 1, "status": "modified"}]}

    def github(self):
        return FakeGitHub({}, self.gh_prs, {"o/r1": repo_meta("o/r1"), "o/r2": repo_meta("o/r2")})


class Killed(Exception):
    pass


def report(error=None):
    return {"schemaVersion": 1, "summary": {"error": {"code": error} if error else None},
            "mutants": [{"fingerprint": f"f{i}", "status": "killed", "operator": "boundary"} for i in range(5)],
            "files": [{"path": "test/a.test.ts", "role": "test"}], "tamper": [], "run": {"changedTests": []}}


class FakeRunner:
    """Stands in for DockerRunner (kind "container") or LocalRunner (kind "local"): same layouts, no execution."""

    def __init__(self, world, kill_after=None, script=None, kind="container"):
        self.world, self.kill_after, self.script, self.kind = world, kill_after, script or {}, kind
        self.calls = []

    def layout(self, wd, tool):
        cls = D.DockerRunner if self.kind == "container" else D.LocalRunner
        return cls.layout(self, wd, tool)

    def run(self, image, mounts, args, network, timeout, wd=None):
        if self.kill_after is not None and len(self.calls) >= self.kill_after:
            raise Killed()
        key = Path(wd).name
        if any(a.endswith("install.sh") for a in args[:2]):
            assert network, "install must have the network"
            tag = "install-scripts" if "--with-scripts" in args else "install"
        else:
            assert not network, "tool runs must be offline"
            tag = re.search(r"out/(\w)\.json'?$", args[-1]).group(1)
        self.calls.append((key, tag, args))
        action = self.script.get((key, tag))
        if callable(action):
            action = action(self, key, args, mounts)
        if action == "infra":
            raise D.InfraError("disk full")
        if tag.startswith("install"):
            if isinstance(action, tuple):
                return D.Result(*action)
            return D.Result(0, "installed", "", 30.0)
        Path(wd, "out", f"{tag}.json").write_text(json.dumps(report(action if isinstance(action, str) else None)))
        return D.Result(1, "", "", 42.0)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = (dict(S.QUOTAS), S.CONTROL_QUOTA, S.SECONDARY_QUOTA)
        S.QUOTAS.clear()
        S.QUOTAS.update({"claude": 3, "codex": 1})
        S.CONTROL_QUOTA = 2
        self.w = World(self.root / "w")
        self.w.agent("o/r1", 1, "claude")
        self.w.agent("o/r1", 2, "claude")
        self.w.agent("o/r1", 3, "claude")
        self.w.agent("o/r2", 4, "claude", lockfile=False)
        self.w.agent("o/r2", 5, "codex")
        self.w.control("o/r1", 10, marker="Co-Authored-By: Claude <noreply@anthropic.com>")
        self.w.control("o/r1", 11)
        self.w.control("o/r2", 12)
        self.tool = self.root / "tool" / "wouldfail.tgz"
        self.tool.parent.mkdir()
        self.tool.write_bytes(b"tarball")

    def tearDown(self):
        S.QUOTAS.clear()
        S.QUOTAS.update(self.saved[0])
        S.CONTROL_QUOTA, S.SECONDARY_QUOTA = self.saved[1], self.saved[2]
        self.tmp.cleanup()

    def driver(self, runner, results="results", clock=CLOCK, dry=False):
        return D.Driver(self.root / results, self.root / "work", runner, self.w.github(), self.tool,
                        {"node": "img-node", "python": "img-py"}, 77, clone_url=f"file://{self.w.root}/remotes/{{repo}}",
                        clock=lambda: clock, dry_run=dry)

    def records(self, results="results"):
        return [json.loads(x) for x in (self.root / results / "prs.jsonl").read_text().splitlines()]


class Runs(Base):
    def test_full_run_quotas_caps_drops_and_controls(self):
        runner = FakeRunner(self.w)
        self.driver(runner).run(self.w.cands, self.w.controls)
        recs = {r["key"]: r for r in self.records()}
        claude = [k for k in ("o/r1#1", "o/r1#2", "o/r1#3")]
        self.assertEqual(sorted(recs[k].get("dropped") or "ok" for k in claude), ["cap", "ok", "ok"])
        self.assertEqual(recs["o/r2#4"]["dropped"], "no-lockfile")
        self.assertIsNone(recs["o/r2#5"]["dropped"])
        controls = [r for r in recs.values() if r["group"] == "control"]
        self.assertEqual(sorted((r["key"], r["dropped"]) for r in controls if not r["key"].startswith("nomatch")),
                         [("o/r1#11", None), ("o/r2#12", None)])
        self.assertNotIn("o/r1#10", recs)  # carries a Claude trailer: never a control
        ok = [r for r in recs.values() if not r.get("dropped")]
        for r in ok:
            self.assertEqual(r["wallA"], 42.0)
            for tag in ("a", "n", "b"):
                self.assertTrue((self.root / "results" / r[tag]).exists())
            self.assertEqual(r["seed"], S.pr_seed(77, r["repo"], r["number"]))
        self.assertFalse(any((self.root / "work").iterdir()))  # work dirs cleaned, analyzed or dropped
        tool_calls = [c for c in runner.calls if c[1] in "anb"]
        self.assertTrue(all("--budget" in c[2][-1] and "--seed" in c[2][-1] for c in tool_calls))
        self.assertTrue(all(("--no-bail" in c[2][-1]) == (c[1] == "n") for c in tool_calls))

    def test_run_b_reverts_the_pr_tests(self):
        seen = {}

        def check_b(runner, key, args, mounts):
            sha = re.search(r"\.\.\.([0-9a-f]{40})", args[-1]).group(1)
            repo = Path(self.root / "work" / key) / "repo"
            seen[key] = (git(repo, "show", f"{sha}:test/a.test.ts"), git(repo, "show", f"{sha}:src/a.ts"))
            return None
        script = {("o_r2_5", "b"): check_b}
        self.driver(FakeRunner(self.w, script=script)).run(self.w.cands, self.w.controls)
        self.assertEqual(seen["o_r2_5"], ("base test", "export const a = 5;"))

    def test_infra_retry_once_then_drop(self):
        script = {("o_r2_5", "install"): "infra"}
        calls = []

        def flaky(runner, key, args, mounts):
            calls.append(1)
            return "infra" if len(calls) == 1 else None
        self.driver(FakeRunner(self.w, script={("o_r2_5", "install"): flaky})).run(self.w.cands, self.w.controls)
        rec = next(r for r in self.records() if r["key"] == "o/r2#5")
        self.assertEqual((rec["dropped"], rec["attempts"]), (None, 2))
        self.driver(FakeRunner(self.w, script=script), results="r2").run(self.w.cands, self.w.controls)
        rec = next(r for r in self.records("r2") if r["key"] == "o/r2#5")
        self.assertEqual((rec["dropped"], rec["attempts"]), ("infra", 2))

    def test_red_baseline_reinstalls_with_scripts_once(self):
        state = []

        def red_then_green(runner, key, args, mounts):
            state.append(1)
            return "WF-E306" if len(state) == 1 else None
        runner = FakeRunner(self.w, script={("o_r2_5", "a"): red_then_green})
        self.driver(runner).run(self.w.cands, self.w.controls)
        rec = next(r for r in self.records() if r["key"] == "o/r2#5")
        self.assertIsNone(rec["dropped"])
        self.assertTrue(rec["manifest"]["installScripts"])
        self.assertIn(("o_r2_5", "install-scripts"), [(k, t) for k, t, _ in runner.calls])

    def test_cannot_measure_and_install_drop(self):
        script = {("o_r2_5", "a"): "WF-E303", ("o_r1_1", "install"): (10, "drop: unsupported-package-manager\n")}
        self.driver(FakeRunner(self.w, script=script)).run(self.w.cands, self.w.controls)
        recs = {r["key"]: r for r in self.records()}
        self.assertEqual(recs["o/r2#5"]["dropped"], "WF-E303")
        self.assertEqual(recs["o/r1#1"]["dropped"], "unsupported-package-manager")

    def test_deadline_stops_before_any_run(self):
        runner = FakeRunner(self.w)
        self.driver(runner, clock=S.parse_ts(D.UNTIL).timestamp() + 1).run(self.w.cands, self.w.controls)
        self.assertEqual(runner.calls, [])


class ResumeAndDryRun(Base):
    def test_kill_anywhere_then_resume_equals_uninterrupted(self):
        full = FakeRunner(self.w)
        self.driver(full, results="want").run(self.w.cands, self.w.controls)
        want = (self.root / "want" / "prs.jsonl").read_text().replace("/want/", "/got/")
        for k in range(0, len(full.calls), 2):
            with self.subTest(kill_after=k):
                d = self.root / "got"
                if d.exists():
                    import shutil
                    shutil.rmtree(d)
                with self.assertRaises(Killed):
                    self.driver(FakeRunner(self.w, kill_after=k), results="got").run(self.w.cands, self.w.controls)
                self.driver(FakeRunner(self.w), results="got").run(self.w.cands, self.w.controls)
                self.assertEqual((d / "prs.jsonl").read_text(), want)

    def test_rerun_after_completion_does_nothing(self):
        self.driver(FakeRunner(self.w)).run(self.w.cands, self.w.controls)
        before = (self.root / "results" / "prs.jsonl").read_bytes()
        again = FakeRunner(self.w)
        self.driver(again).run(self.w.cands, self.w.controls)
        self.assertEqual(again.calls, [])
        self.assertEqual((self.root / "results" / "prs.jsonl").read_bytes(), before)

    def test_torn_journal_line_is_redone(self):
        self.driver(FakeRunner(self.w)).run(self.w.cands, self.w.controls)
        p = self.root / "results" / "prs.jsonl"
        lines = p.read_text().splitlines()
        p.write_text("\n".join(lines[:-1]) + "\n" + lines[-1][:20])
        again = FakeRunner(self.w)
        self.driver(again).run(self.w.cands, self.w.controls)
        self.assertEqual(p.read_text().splitlines(), lines)

    def test_dry_run_runs_and_writes_nothing(self):
        runner = FakeRunner(self.w)
        plan = self.driver(runner, dry=True).run(self.w.cands, self.w.controls)
        self.assertEqual(runner.calls, [])
        self.assertFalse((self.root / "results").exists())
        self.assertFalse((self.root / "work").exists())
        actions = [p["action"] for p in plan]
        self.assertIn("run", actions)
        self.assertIn("match-control", actions)
        self.assertLessEqual(actions.count("run"), sum(S.QUOTAS.values()))  # a dry run assumes every PR is analyzable

    def test_cli_dry_run(self):
        cand = self.root / "c.jsonl"
        ctl = self.root / "k.jsonl"
        cand.write_text("".join(json.dumps(c) + "\n" for c in self.w.cands))
        ctl.write_text("".join(json.dumps(c) + "\n" for c in self.w.controls))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            D.main(["--candidates", str(cand), "--controls", str(ctl), "--study-randomness", "ab", "--tool", "x.tgz",
                    "--image-node", "n", "--image-py", "p", "--work", str(self.root / "w2"),
                    "--results", str(self.root / "r2"), "--dry-run"])
        self.assertTrue(out.getvalue().strip())
        self.assertFalse((self.root / "r2").exists())
        self.assertTrue(json.loads(err.getvalue().splitlines()[-1])["dryRun"])


if __name__ == "__main__":
    unittest.main()
