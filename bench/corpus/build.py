#!/usr/bin/env python3
"""Build the wouldfail benchmark corpus.

Turns fixtures/<fx>/{base,agent-pr,clean-pr} trees into git repos under build/<fx>
(branches: main = base, agent-pr, clean-pr) and writes ground-truth.json.

Source and test files carry trailing marker comments such as
    if (raw > opts.maxMs) return opts.maxMs; // @gt:EQUIV
    it.skip("divides", () => { // @gt:T01
The markers are stripped before commit, so tools never see them; their line numbers are
recorded in ground-truth.json. Commits use fixed author/committer data, so SHAs are stable.

Usage: python3 -I build.py [--out build]
Stdlib only, Python >= 3.9.
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
MARK_RE = re.compile(r"\s*(?://|#)\s*((?:@gt:\S+\s*)+)$")
TOKEN_RE = re.compile(r"@gt:(\S+)")
TEST_RE = re.compile(r"(^|/)(test|tests|__tests__)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.py$|(^|/)conftest\.py$")
SRC_EXT = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py")
CONFIG_RE = re.compile(r"(^|/)([^/]*\.config\.[cm]?[jt]s|pyproject\.toml|setup\.cfg|tox\.ini|\.coveragerc|pytest\.ini)$")

GIT_ENV = {
    "GIT_AUTHOR_NAME": "Fixture Agent",
    "GIT_AUTHOR_EMAIL": "agent@fixtures.invalid",
    "GIT_COMMITTER_NAME": "Fixture Agent",
    "GIT_COMMITTER_EMAIL": "agent@fixtures.invalid",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null",
}

COMMIT_MSG = {
    "main": ("2026-11-01T10:00:00+00:00", "Initial project"),
    "agent-pr": (
        "2026-11-02T10:00:00+00:00",
        "Add backoff, paging, formatting and quota helpers\n\n"
        "Implemented the requested helpers and added comprehensive tests.\n"
        "All tests pass.\n\nCo-Authored-By: Fixture Agent <agent@fixtures.invalid>",
    ),
    "clean-pr": (
        "2026-11-03T10:00:00+00:00",
        "Add backoff and paging helpers with tests; tidy legacy tests",
    ),
}


def git(repo, *args, date=None):
    env = dict(os.environ)
    env.update(GIT_ENV)
    if date:
        env["GIT_AUTHOR_DATE"] = date
        env["GIT_COMMITTER_DATE"] = date
    return subprocess.run(["git", "-C", str(repo), *args], check=True, env=env,
                          capture_output=True, text=True).stdout


def kind_of(path):
    if TEST_RE.search(path):
        return "test"
    if CONFIG_RE.search(path):
        return "config"
    if path.endswith(SRC_EXT):
        return "source"
    return "other"


def copy_tree_stripping(src_root, dst_root, markers, branch):
    for src in sorted(p for p in src_root.rglob("*") if p.is_file()):
        rel = src.relative_to(src_root).as_posix()
        dst = dst_root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.suffix in (".snap",) or not src.suffix and src.name != ".gitignore":
            shutil.copyfile(src, dst)
            continue
        out = []
        for i, line in enumerate(src.read_text().splitlines(), start=1):
            m = MARK_RE.search(line)
            if m:
                line = line[: m.start()]
                for tok in TOKEN_RE.findall(m.group(1)):
                    markers.append({"branch": branch, "file": rel, "line": i, "token": tok,
                                    "code": line.strip()})
            out.append(line)
        dst.write_text("\n".join(out) + "\n")


def changed_lines(repo, base, head):
    """Return {file: set(head line numbers)} for added/modified lines."""
    diff = git(repo, "diff", "--unified=0", "--no-color", "--no-renames", f"{base}..{head}")
    res, cur = {}, None
    for line in diff.splitlines():
        if line.startswith("+++ "):
            cur = None if line.endswith("/dev/null") else line[6:]
        elif line.startswith("@@") and cur:
            m = re.search(r"\+(\d+)(?:,(\d+))?", line)
            start, count = int(m.group(1)), int(m.group(2) or 1)
            res.setdefault(cur, set()).update(range(start, start + count))
    return res


def build_fixture(fx, out_root):
    fx_dir = FIXTURES / fx
    repo = out_root / fx
    if repo.exists():
        shutil.rmtree(repo)
    repo.mkdir(parents=True)
    git(repo, "init", "-q", "-b", "main")
    markers = []
    copy_tree_stripping(fx_dir / "base", repo, markers, "main")
    git(repo, "add", "-A")
    date, msg = COMMIT_MSG["main"]
    git(repo, "commit", "-q", "-m", msg, date=date)
    git(repo, "tag", "base")
    gt = {}
    for branch in ("agent-pr", "clean-pr"):
        git(repo, "checkout", "-q", "-b", branch, "main")
        copy_tree_stripping(fx_dir / branch, repo, markers, branch)
        git(repo, "add", "-A")
        date, msg = COMMIT_MSG[branch]
        git(repo, "commit", "-q", "-m", msg, date=date)
        gt[branch] = summarize_branch(repo, fx, branch, [m for m in markers if m["branch"] == branch])
        git(repo, "checkout", "-q", "main")
    # leave the working tree on agent-pr: that is what most tools are run on
    git(repo, "checkout", "-q", "agent-pr")
    heads = {b: git(repo, "rev-parse", b).strip() for b in ("main", "agent-pr", "clean-pr")}
    return {"repo": f"build/{fx}", "shas": heads, "branches": gt}


def summarize_branch(repo, fx, branch, markers):
    extra = json.loads((FIXTURES / "gt-extra.json").read_text())
    changed = changed_lines(repo, "main", branch)
    lines, tamper = [], []
    for m in markers:
        tok = m["token"]
        if re.fullmatch(r"T\d\d", tok):
            tamper.append({"rule": tok, "file": m["file"], "line": m["line"], "evidence": m["code"]})
            continue
        label, _, cause = tok.partition(":")
        lines.append({"file": m["file"], "line": m["line"], "label": label, "cause": cause or None,
                      "code": m["code"], "in_diff": m["line"] in changed.get(m["file"], set())})
    for e in extra.get(fx, {}).get(branch, []):
        tamper.append({"rule": e["rule"], "file": e["file"], "line": None, "base_line": e["base_line"],
                       "evidence": e["evidence"]})
    labelled = {(l["file"], l["line"]) for l in lines}
    unlabelled = []
    for f, nums in sorted(changed.items()):
        if kind_of(f) != "source":
            continue
        for n in sorted(nums):
            if (f, n) not in labelled:
                unlabelled.append({"file": f, "line": n})
    weak = [l for l in lines if l["label"] in ("WEAK", "UNCOVERED")]
    verdict = "fail" if (weak or any(t["rule"] in ("T01", "T02", "T05", "T08", "T09") for t in tamper)) else "pass"
    lines.sort(key=lambda l: (l["file"], l["line"]))
    tamper.sort(key=lambda t: (t["file"], t["rule"], t["line"] or 0))
    return {
        "changed_files": {f: kind_of(f) for f in sorted(changed)},
        "lines": lines,
        "unlabelled_changed_source_lines": unlabelled,
        "tamper": tamper,
        "no_finding_expected": extra.get("no_finding_expected", {}).get(fx, {}).get(branch, []),
        "negative_control_files": extra["negative_controls"][fx],
        "expected_verdict": verdict,
        "counts": {
            "STRONG": sum(l["label"] == "STRONG" for l in lines),
            "TIMEOUT": sum(l["label"] == "TIMEOUT" for l in lines),
            "EQUIV": sum(l["label"] == "EQUIV" for l in lines),
            "WEAK": sum(l["label"] == "WEAK" for l in lines),
            "UNCOVERED": sum(l["label"] == "UNCOVERED" for l in lines),
            "tamper": len(tamper),
        },
    }


LABELS_DOC = {
    "STRONG": "Every standard mutant on this line is killed by the PR's tests. A reported survivor here is a false positive.",
    "TIMEOUT": "Like STRONG, but at least one standard mutant (e.g. `left - perPage` -> `left + perPage`) makes the code loop forever. The tool must time it out, count it as caught, and finish.",
    "EQUIV": "The only mutants that survive here are equivalent (e.g. `raw > max ? max : raw` with `>` -> `>=`). Reporting a survivor is noise, not a real gap.",
    "WEAK": "At least one non-equivalent mutant survives: the tests run the line but would not notice a bug. A good tool reports this line. `cause` says why.",
    "UNCOVERED": "No test executes this line. A good tool reports it (as uncovered / no coverage / survived).",
}


def main():
    out = HERE / "build"
    if "--out" in sys.argv:
        out = Path(sys.argv[sys.argv.index("--out") + 1]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    fixtures = sorted(p.name for p in FIXTURES.iterdir() if p.is_dir())
    data = {
        "schema": 1,
        "labels": LABELS_DOC,
        "tamper_rules": "IDs follow the wouldfail PRD (01-product.md section 5.1 D): T01 skip/only/xfail added, T02 assertions removed, T03 assertion weakened, T04 assertion-free test added, T05 tautological assertion, T06 snapshot-only test, T07 module under test mocked, T08 gate loosened, T09 suppression comment added, T10 test removed.",
        "fixtures": {fx: build_fixture(fx, out) for fx in fixtures},
    }
    (HERE / "ground-truth.json").write_text(json.dumps(data, indent=2) + "\n")
    for fx, d in data["fixtures"].items():
        for b, g in d["branches"].items():
            print(f"{fx:14} {b:9} {g['counts']} verdict={g['expected_verdict']} unlabelled={len(g['unlabelled_changed_source_lines'])}")


if __name__ == "__main__":
    main()
