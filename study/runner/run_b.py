#!/usr/bin/env python3
"""Run B helper (plan/study/protocol.md §4 step 8). Stdlib only, Python >= 3.9.

Makes the synthetic commit for run B: the PR head tree with every test file reverted to its merge-base
version, PR-added test files removed, and test files the PR deleted restored. Source, config and every
other file stay exactly as at head, so run A and run B mutate the same source diff with the same seed.

  run_b.py --repo PATH --base <merge-base sha> --head <head sha> [--report a.json] [--branch NAME]

Prints the new commit SHA (parent: head). It works through a temporary index: the working tree, HEAD,
the real index and every ref are left alone (unless --branch asks for one ref to be written).
The commit is deterministic: author, committer and dates are copied from head.

Which files are tests: the union of the run-A report's `files[]` with role "test" (wouldfail's own
classification, when --report is given) and the study's test regex (study/harvest/studylib.py TEST_RE),
so snapshots and fixtures under test dirs count as tests.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "harvest"))
from studylib import TEST_RE  # noqa: E402


def git(repo, *args, env=None, inp=None):
    r = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, env=env, input=inp)
    if r.returncode:
        raise RuntimeError(f"git {' '.join(args)}: {r.stderr.decode(errors='replace').strip()}")
    return r.stdout.decode()


def changed(repo, base, head):
    """[(status, path)] with renames split into delete + add, so each path is judged on its own."""
    out = git(repo, "diff", "--name-status", "--no-renames", "-z", base, head)
    parts = [p for p in out.split("\0") if p]
    return [(parts[i][0], parts[i + 1]) for i in range(0, len(parts), 2)]


def ls_entry(repo, rev, path):
    line = git(repo, "ls-tree", "-z", rev, "--", path).rstrip("\0")
    if not line:
        return None
    meta, _ = line.split("\t", 1)
    mode, _type, sha = meta.split()
    return mode, sha


def test_paths_from_report(report):
    if not report:
        return set()
    data = json.loads(Path(report).read_text())
    return {f["path"] for f in data.get("files", []) if f.get("role") == "test"}


def make_run_b(repo, base, head, report=None, branch=None):
    tests_from_report = test_paths_from_report(report)
    plan = []
    for status, path in changed(repo, base, head):
        if path in tests_from_report or TEST_RE.search(path):
            plan.append((status, path))
    head_commit = git(repo, "rev-parse", "--verify", f"{head}^{{commit}}").strip()
    with tempfile.TemporaryDirectory() as tmp:
        env = {**os.environ, "GIT_INDEX_FILE": str(Path(tmp) / "index")}
        git(repo, "read-tree", head_commit, env=env)
        for status, path in plan:
            at_base = ls_entry(repo, base, path)
            if at_base is None:  # added by the PR (or typechanged into existence): remove
                git(repo, "update-index", "--force-remove", "--", path, env=env)
            else:  # modified, deleted or typechanged: back to the merge-base version
                mode, sha = at_base
                git(repo, "update-index", "--add", "--cacheinfo", f"{mode},{sha},{path}", env=env)
        tree = git(repo, "write-tree", env=env).strip()
    fmt = git(repo, "show", "-s", "--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI", head_commit).split("\0")
    cenv = {**os.environ, "GIT_AUTHOR_NAME": fmt[0], "GIT_AUTHOR_EMAIL": fmt[1], "GIT_AUTHOR_DATE": fmt[2],
            "GIT_COMMITTER_NAME": fmt[3], "GIT_COMMITTER_EMAIL": fmt[4], "GIT_COMMITTER_DATE": fmt[5].strip()}
    msg = f"study run B: tests reverted to {base[:12]}\n\nreverted: {len(plan)} test paths\n"
    sha = git(repo, "commit-tree", tree, "-p", head_commit, env=cenv, inp=msg.encode()).strip()
    if branch:
        git(repo, "update-ref", f"refs/heads/{branch}", sha)
    return sha, plan


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--repo", required=True)
    ap.add_argument("--base", required=True, help="merge-base of the PR's base and head")
    ap.add_argument("--head", required=True)
    ap.add_argument("--report", help="run-A wouldfail JSON, for its files[] roles")
    ap.add_argument("--branch", help="also point refs/heads/<branch> at the commit")
    ap.add_argument("--json", action="store_true", help="print the plan too")
    a = ap.parse_args(argv)
    sha, plan = make_run_b(a.repo, a.base, a.head, a.report, a.branch)
    if a.json:
        print(json.dumps({"commit": sha, "reverted": [{"status": s, "path": p} for s, p in plan]}, indent=1))
    else:
        print(sha)
    return 0


if __name__ == "__main__":
    sys.exit(main())
