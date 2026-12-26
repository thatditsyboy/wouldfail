#!/usr/bin/env python3
"""Timing check for analyze.py at the study's real size (plan/study/compute-budget.md §6).

  timing_check.py [--prs 350] [--bootstrap 10000] [--keep DIR]

Builds a synthetic results directory shaped like the study:
- 250 agent PRs in 4 strata, 100 unmarked controls, about 90 repos, merged Jun-Nov 2026, TS/JS/Python
- runs A, N and B per PR (about 30 mutants over all 9 operators, 3 changed tests)
- an audit of 200 survivors + 30 clamp items + 70 tamper items by one rater (OD-1), 15% re-labelled blind

Then it times the full analysis: every primary, secondary, audit and sensitivity outcome (8 sensitivity
analyses, some of them per month or language). Prints JSON. Deterministic: random.Random(2026).
"""
import argparse
import csv
import json
import platform
import random
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import analyze  # noqa: E402

OPS = ("boundary", "equality", "negate", "logical", "return", "arithmetic", "constant", "boolean", "delete")
STRATA = (("claude", 70), ("copilot", 70), ("codex", 50), ("other", 60))
LABELS = ("real-gap", "real-gap", "real-gap", "equivalent", "noise", "tool-error")


def build(root, n_prs=350, seed=2026):
    rng = random.Random(seed)
    root = Path(root)
    scale = n_prs / 350
    groups = [(s, max(1, round(n * scale))) for s, n in STRATA] + [("control", max(1, round(100 * scale)))]
    n_repos = max(2, round(90 * scale))
    recs, survivors = [], []
    for stratum, count in groups:
        for i in range(count):
            repo = f"org{rng.randrange(n_repos)}/proj"
            key = f"{repo}#{stratum}{i}"
            agent = stratum != "control"
            p_kill = 0.62 if agent else 0.70
            tests = [f"t{j}.test.ts::case{j}" for j in range(3)]
            muts_a, muts_n, muts_b = [], [], []
            for m in range(rng.randint(15, 45)):
                op = OPS[rng.randrange(len(OPS))]
                st = rng.choices(("killed", "survived", "uncovered", "timeout"), (p_kill, 0.9 - p_kill, 0.08, 0.02))[0]
                cov = [] if st == "uncovered" else rng.sample(tests, rng.randint(1, 3))
                fail = rng.sample(cov, rng.randint(1, len(cov))) if st in ("killed", "timeout") and cov else []
                fp = f"{key}:m{m}"
                base = {"fingerprint": fp, "operator": op, "status": st, "coveringTests": cov, "failingTests": fail}
                muts_a.append(base)
                muts_n.append({**base, "status": "survived" if st == "killed" and rng.random() < 0.01 else st})
                muts_b.append({**base, "status": "survived" if st == "killed" and rng.random() < 0.3 else st})
                if st == "survived":
                    survivors.append((key, fp, op, "agent" if agent else "control"))
            changed = [{"id": t, "file": t.split("::")[0], "change": "added", "pattern": "^" + t.replace(".", r"\.") + "$"}
                       for t in tests]
            tamper = [{"rule": rng.choice(("T01", "T02", "T03", "T08")), "severity": rng.choice(("error", "warn"))}
                      for _ in range(rng.random() < 0.06)]
            d = root / "reports" / f"{stratum}{i}"
            d.mkdir(parents=True)
            for tag, muts in (("a", muts_a), ("n", muts_n), ("b", muts_b)):
                (d / f"{tag}.json").write_text(json.dumps({"run": {"changedTests": changed}, "mutants": muts,
                                                           "tamper": tamper if tag == "a" else []}))
            recs.append({"key": key, "repo": repo, "group": "agent" if agent else "control",
                         "stratum": stratum, "kind": "primary", "agent": stratum, "agentCommitShare": rng.random(),
                         "mergedAt": f"2026-{rng.randint(6, 11):02d}-15T10:00:00Z", "stars": rng.choice((150, 800, 5000)),
                         "language": rng.choice(("TypeScript", "JavaScript", "Python")), "dropped": None,
                         "wallA": rng.uniform(20, 400), "a": f"reports/{stratum}{i}/a.json",
                         "n": f"reports/{stratum}{i}/n.json", "b": f"reports/{stratum}{i}/b.json"})
    (root / "prs.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs))
    audit = root / "audit"
    audit.mkdir()
    items, labels, relabels = [], [], []
    picks = rng.sample(survivors, min(230, len(survivors)))
    for k, (key, fp, op, _g) in enumerate(picks):
        iid = f"S{k:04d}"
        lab = rng.choice(LABELS)
        items.append({"item_id": iid, "item_type": "survivor", "pr_key": key, "operator": op, "fingerprint": fp,
                      "language": rng.choice(("ts", "js", "py")), "is_clamp": "true" if k >= 200 else "false"})
        labels.append({"item_id": iid, "label": lab, "type_invalid": "no", "labelled_at": "2027-01-04T10:00Z"})
        if rng.random() < 0.15:  # OD-1: blind re-label 6 days later, about 85% agreement
            again = lab if rng.random() < 0.85 else rng.choice(LABELS)
            relabels.append({"item_id": iid, "label": again, "relabelled_at": "2027-01-10T10:00Z"})
    for k in range(70):
        iid = f"T{k:04d}"
        lab = "true-positive" if rng.random() < 0.9 else "false-positive"
        items.append({"item_id": iid, "item_type": "tamper", "rule": rng.choice(("T01", "T02", "T08")), "severity": "error"})
        labels.append({"item_id": iid, "label": lab, "labelled_at": "2027-01-04T10:00Z"})
    for name, rows in (("items.csv", items), ("labels.csv", labels), ("relabel.csv", relabels)):
        cols = sorted({c for r in rows for c in r}) or ["item_id"]
        with (audit / name).open("w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=cols)
            w.writeheader()
            w.writerows(rows)
    return len(recs)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--prs", type=int, default=350)
    ap.add_argument("--bootstrap", type=int, default=10000)
    ap.add_argument("--keep")
    a = ap.parse_args(argv)
    root = Path(a.keep) if a.keep else Path(tempfile.mkdtemp())
    try:
        t0 = time.time()
        n = build(root, a.prs)
        t_build = time.time() - t0
        t1 = time.time()
        res = analyze.analyze(root, 12345, a.bootstrap)
        t_analyze = time.time() - t1
        out = {"prs": n, "bootstrap": a.bootstrap, "buildSeconds": round(t_build, 1),
               "analyzeSeconds": round(t_analyze, 1), "sensitivityAnalyses": len(res["sensitivity"]),
               "p2": res["primary"]["P2"].get("categories"), "noiseGate": (res["audit"] or {}).get("V1_noise", {}).get("gate"),
               "python": platform.python_version(), "machine": f"{platform.system()} {platform.machine()}"}
        print(json.dumps(out, sort_keys=True))
        return 0
    finally:
        if not a.keep:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
