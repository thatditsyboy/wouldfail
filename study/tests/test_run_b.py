"""Tests for study/runner/run_b.py on a throwaway git repo."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runner"))
import run_b  # noqa: E402

ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x.invalid", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@x.invalid", "GIT_AUTHOR_DATE": "2026-09-01T10:00:00Z",
       "GIT_COMMITTER_DATE": "2026-09-01T10:00:00Z"}


def sh(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, env=ENV).stdout.decode()


def write(repo, files):
    for p, text in files.items():
        f = Path(repo) / p
        if text is None:
            f.unlink()
            continue
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text)


class RunB(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        r = self.repo = Path(self.tmp.name)
        sh(r, "init", "-q", "-b", "main")
        write(r, {"src/a.ts": "a1\n", "test/a.test.ts": "ta1\n", "test/old.test.ts": "old\n",
                  "tests/test_x.py": "x1\n", "test/__snapshots__/a.test.ts.snap": "s1\n", "README.md": "r1\n",
                  "vitest.config.ts": "c1\n", "spec/helpers.js": "h1\n"})
        sh(r, "add", "-A")
        sh(r, "commit", "-q", "-m", "base")
        self.base = sh(r, "rev-parse", "HEAD").strip()
        sh(r, "checkout", "-q", "-b", "pr")
        write(r, {"src/a.ts": "a2\n", "src/b.ts": "b2\n", "test/a.test.ts": "ta2\n", "test/b.test.ts": "tb2\n",
                  "test/old.test.ts": None, "tests/test_x.py": "x2\n", "test/__snapshots__/a.test.ts.snap": "s2\n",
                  "README.md": "r2\n", "vitest.config.ts": "c2\n", "spec/helpers.js": "h2\n"})
        sh(r, "add", "-A")
        sh(r, "commit", "-q", "-m", "pr")
        self.head = sh(r, "rev-parse", "HEAD").strip()

    def tearDown(self):
        self.tmp.cleanup()

    def show(self, rev, path):
        r = subprocess.run(["git", "-C", str(self.repo), "show", f"{rev}:{path}"], capture_output=True)
        return r.stdout.decode() if r.returncode == 0 else None

    def test_tests_revert_and_everything_else_stays_at_head(self):
        status_before = sh(self.repo, "status", "--porcelain")
        sha, plan = run_b.make_run_b(self.repo, self.base, self.head)
        self.assertEqual(self.show(sha, "test/a.test.ts"), "ta1\n")
        self.assertIsNone(self.show(sha, "test/b.test.ts"))  # added by the PR
        self.assertEqual(self.show(sha, "test/old.test.ts"), "old\n")  # deleted by the PR comes back
        self.assertEqual(self.show(sha, "tests/test_x.py"), "x1\n")
        self.assertEqual(self.show(sha, "test/__snapshots__/a.test.ts.snap"), "s1\n")
        for p, want in (("src/a.ts", "a2\n"), ("src/b.ts", "b2\n"), ("README.md", "r2\n"), ("vitest.config.ts", "c2\n"),
                        ("spec/helpers.js", "h2\n")):
            self.assertEqual(self.show(sha, p), want, p)
        self.assertEqual(sh(self.repo, "rev-parse", f"{sha}^").strip(), self.head)
        # nothing else touched: HEAD, index, working tree, refs
        self.assertEqual(sh(self.repo, "rev-parse", "HEAD").strip(), self.head)
        self.assertEqual(sh(self.repo, "status", "--porcelain"), status_before)
        self.assertNotIn("run", sh(self.repo, "for-each-ref", "--format=%(refname)"))
        # the source diff against the merge-base is identical to the PR's
        self.assertEqual(sh(self.repo, "diff", self.base, self.head, "--", "src"),
                         sh(self.repo, "diff", self.base, sha, "--", "src"))
        self.assertEqual(sh(self.repo, "diff", "--name-only", self.base, sha).split(),
                         ["README.md", "spec/helpers.js", "src/a.ts", "src/b.ts", "vitest.config.ts"])

    def test_report_roles_extend_the_regex(self):
        report = Path(self.tmp.name) / "a.json"
        report.write_text(json.dumps({"files": [{"path": "spec/helpers.js", "role": "test"}]}))
        sha, _ = run_b.make_run_b(self.repo, self.base, self.head, str(report))
        self.assertEqual(self.show(sha, "spec/helpers.js"), "h1\n")

    def test_deterministic_and_branch_option(self):
        a, _ = run_b.make_run_b(self.repo, self.base, self.head)
        b, _ = run_b.make_run_b(self.repo, self.base, self.head, branch="study-run-b")
        self.assertEqual(a, b)
        self.assertEqual(sh(self.repo, "rev-parse", "study-run-b").strip(), a)


if __name__ == "__main__":
    unittest.main()
