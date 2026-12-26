#!/usr/bin/env python3
"""Synthetic wouldfail report JSON v1 built from the corpus answer key, for testing the BT report.

A "perfect" report gives every labelled line the status its label implies, every ground-truth
tamper pair, and the expected verdict. Tests then perturb it. Also usable as a fake CLI backend:
  python3 -I synth.py <fixture> <branch>   prints the report on stdout.
"""
import json
import sys
from pathlib import Path

CORPUS = Path(__file__).resolve().parents[2] / "corpus"
GT = json.loads((CORPUS / "ground-truth.json").read_text())
STATUS = {"STRONG": "killed", "TIMEOUT": "timeout", "EQUIV": "equivalent", "WEAK": "survived", "UNCOVERED": "uncovered"}


def report(fx, br):
    g = GT["fixtures"][fx]["branches"][br]
    mutants = []
    for i, x in enumerate(sorted(g["lines"], key=lambda x: (x["file"], x["line"])), start=1):
        st = STATUS[x["label"]]
        mutants.append({
            "id": f"m{i}", "fingerprint": f"fp{i:04d}", "file": x["file"], "package": ".", "function": "f",
            "line": x["line"], "column": 1, "endLine": x["line"], "endColumn": 2,
            "anchor": {"line": x["line"], "endLine": x["line"]},
            "operator": "boundary", "original": ">", "replacement": ">=",
            "lineText": {"original": x["code"], "mutated": x["code"]},
            "status": st, "statusReason": "pattern:clamp" if st == "equivalent" else None,
            "tests": [] if st == "uncovered" else ["test/x.test.ts"], "coveringTests": [],
            "killedBy": "test/x.test.ts" if st == "killed" else None, "failureMessage": None})
    tamper = [{"rule": t["rule"], "severity": "error", "file": t["file"], "line": t.get("line") or 1, "baseLine": None,
               "message": "m", "evidence": "e", "fix": "f"} for t in g["tamper"]]
    agent = br == "agent-pr"
    verdict = g["expected_verdict"]
    executed = sum(m["status"] in ("killed", "timeout", "survived") for m in mutants)
    return {
        "schemaVersion": 1, "tool": {"name": "wouldfail", "version": "0.0.0"},
        "run": {"canaries": {"count": 2, "passed": 2}, "linesSampled": {"mutated": len(mutants), "total": len(mutants)},
                "startedAt": "2026-12-11T00:00:00Z"},
        "summary": {"verdict": verdict, "scoreVerdict": verdict, "tamperVerdict": "fail" if agent else "pass",
                    "score": None, "exitCode": 1 if verdict == "fail" else 0, "error": None,
                    "excluded": {"equivalent": sum(m["status"] == "equivalent" for m in mutants)}},
        "files": [], "skipped": [], "mutants": mutants, "tamper": tamper,
        "timing": {"totalMs": 5000, "phases": {"mutants": max(1, executed) * 50}},
    }


def write_run(root, fx, br, rid, rep=None, wall=5.0, sub="corpus/wouldfail", **meta_extra):
    d = Path(root) / sub
    d.mkdir(parents=True, exist_ok=True)
    rep = report(fx, br) if rep is None else rep
    base = d / f"{fx}.{br}.{rid}"
    Path(str(base) + ".out").write_text(json.dumps(rep))
    meta = {"tool": "wouldfail", "fixture": fx, "branch": br, "run": rid, "rc": rep["summary"]["exitCode"],
            "wall_s": wall, "new_files_in_repo": [], "tracked_files_modified": [], "tmpdir_leftovers": [],
            "home_writes": [], "stray_processes_after_exit": [], "signal": None}
    meta.update(meta_extra)
    Path(str(base) + ".meta.json").write_text(json.dumps(meta))
    return base


if __name__ == "__main__":
    print(json.dumps(report(sys.argv[1], sys.argv[2])))
