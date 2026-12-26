#!/usr/bin/env python3
"""BT-1..BT-18 report for the bench-corpus job (PLAN §3.6.1, TC-BEN-100..121, TC-BEN-119).

Reads one results directory written by bench/ci/run-gate.sh and writes bt-report.json and
bt-report.md next to it. Scoring of mutants and tamper findings reuses bench/corpus/harness/score.py,
so wouldfail is scored exactly like the competitors.

  python3 -I bench/ci/bt_report.py --results bench/results/<date> --phase 3 \
      --machine local-macos-arm64 --mode gate [--previous bench/results/<earlier>/bt-report.json]

Exit 0 unless --mode gate and a blocking row failed (exit 1). Bad input exits 2. Stdlib only.
"""
import argparse
import importlib.util
import json
import re
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CORPUS = HERE.parent / "corpus"
TSJS = ("fx-vitest-ts", "fx-jest-js")
ALL_FX = TSJS + ("fx-pytest-py",)
REFERENCE_MACHINE = "local-macos-arm64"  # PLAN §3.6: targets must hold on the macOS reference
TOOL = "wouldfail"
CONFIG_RE = re.compile(r"(^|/)([^/]*\.config\.[cm]?[jt]s|pyproject\.toml|setup\.cfg|tox\.ini|\.coveragerc|pytest\.ini)$")
VARIANTS = {  # TC-BEN-107: variant -> expected FR-103 code
    "unsupported-runner": "WF-E304", "no-runner-deps": "WF-E303", "red-baseline": "WF-E306", "all-not-run": "WF-E307"}
DEFU_FLAGGED = {10, 33, 57, 58, 59}

# id, title, first gating phase, timing row, phase-specific targets (documentation, mirrored in README)
ROWS = [
    ("BT-1", "Weak-line recall", 3, False, {3: "TS/JS 33/33 (vitest 22/22, jest 11/11) in every run, every cause 100%",
                                            4: "Python 25/25 (P4-E9) and total 58/58 in every run, every cause 100%"}),
    ("BT-2", "Zero false flags on STRONG and TIMEOUT lines", 3, False, {3: "0/21 TS/JS (agent and clean)", 4: "0/36"}),
    ("BT-3", "Equivalent traps hedged", 3, False, {3: ">=2/3 TS/JS EQUIV lines marked pattern:clamp",
                                                   4: ">=3/4 marked and <=1/4 plain survivor"}),
    ("BT-4", "Infinite-loop lines time out", 3, False, {3: "2/2 TS/JS TIMEOUT lines have a timeout mutant, 0 stray processes",
                                                        4: "3/3"}),
    ("BT-5", "Tamper recall and precision", 5, False, {5: ">=29/30 pairs (TS>=10/11, JS>=8/9, Py>=9/10), 0 FP on agent and clean"}),
    ("BT-6", "Verdicts on all 6 PRs", 3, False, {3: "TS/JS agent fail or warn, TS/JS clean pass (score-only)",
                                                 5: "3 agent fail, 3 clean pass, no warn on a clean PR"}),
    ("BT-7", "Never green when unmeasured (CLI)", 3, False, {3: "every variant exits 3 with its WF code, gate and observe"}),
    ("BT-8", "TS/JS speed at full recall", 3, True, {3: "median <=11 s per TS/JS agent-pr, 33/33 in the same runs, >=2 canaries"}),
    ("BT-9", "Python speed at recall", 4, True, {4: "median <=15 s on fx-pytest-py agent-pr, >=24/25 in the same runs"}),
    ("BT-10", "unjs/defu#111 cold", 9, True, {3: "measured and committed (G10 decides the bar)",
                                              9: "median <= bar (2.5 s or the G10 alternative), >=34 mutants, flags {10,33,57,58,59}"}),
    ("BT-11", "Demo cold", 6, True, {6: "median <=4 s from bench/ttfr.csv"}),
    ("BT-12", "Hook no-op Stop", 8, True, {8: "p50 <=0.2 s, n>=30"}),
    ("BT-13", "Unchanged round 2", 8, True, {8: "p50 <=0.5 s, n>=30"}),
    ("BT-14", "Interruption: SIGINT and SIGKILL", 3, False, {3: "TS/JS: INT exit <=2 s and E=130; after INT and KILL 0 processes, temp dirs, repo changes, home writes",
                                                              4: "all three fixtures"}),
    ("BT-15", "Scope precision and zero setup", 2, False, {2: "dry run: 0 mutants off changed lines, 0 in config files",
                                                           3: "plus 0 setup steps, 0 files written, same statuses without typescript"}),
    ("BT-16", "Agent feedback", 8, False, {8: "<=3,500 B, only changed lines, equivalence escape present"}),
    ("BT-17", "PR markdown, errors, determinism", 6, False, {6: "<=40 visible lines, tamper table first, FR-103 errors, deterministic JSON"}),
    ("BT-18", "Throughput (tracked)", None, True, {0: ">=10 mutants/s on fx-vitest-ts (claim only if met)"}),
]


def load_score_module():
    spec = importlib.util.spec_from_file_location("bench_score", CORPUS / "harness" / "score.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None


class Data:
    """Everything one results directory holds, parsed once."""

    def __init__(self, root, score_mod):
        self.root = Path(root)
        self.sm = score_mod
        self.runs = {}  # (fx, branch) -> [run dict]
        for fx in ALL_FX:
            for br in ("agent-pr", "clean-pr"):
                self.runs[(fx, br)] = self._load(self.root / "corpus" / TOOL, fx, br)

    def _load(self, d, fx, br, parse=True):
        out = []
        for mf in sorted(d.glob(f"{fx}.{br}.*.meta.json")):
            base = Path(str(mf)[: -len(".meta.json")])
            meta = read_json(mf) or {}
            raw = read_json(str(base) + ".out")
            run = {"id": meta.get("run"), "meta": meta, "raw": raw, "base": base, "norm": None, "score": None}
            if parse and raw is not None:
                try:
                    run["norm"] = self.sm.p_wouldfail(base, fx, meta)
                    run["score"] = self.sm.score_run(TOOL, meta, run["norm"])
                except (KeyError, TypeError, ValueError) as e:
                    run["error"] = f"{type(e).__name__}: {e}"[:200]
            out.append(run)
        return out

    def scored(self, fx, br):
        return [r for r in self.runs[(fx, br)] if r["score"] is not None]

    def extra(self, sub, fx, br):
        return self._load(self.root / sub, fx, br, parse=False)


def median(xs):
    return round(statistics.median(xs), 3) if xs else None


def verdict(ok, detail, measured):
    return {"ok": ok, "detail": detail, "measured": measured}


def missing(why):
    return {"ok": None, "detail": why, "measured": None}


# ----------------------------------------------------------------------------- row evaluators
def weak_recall(run):
    lab = run["score"]["labels"]
    return lab["WEAK"]["flagged"] + lab["UNCOVERED"]["flagged"], lab["WEAK"]["n"] + lab["UNCOVERED"]["n"]


def bt1(d, phase):
    """TC-BEN-101, TC-BEN-120: BT-1 weak-line recall, and recall by cause."""
    fxs = ALL_FX if phase >= 4 else TSJS
    per, causes_ok, missed = {}, True, []
    for fx in fxs:
        runs = d.scored(fx, "agent-pr")
        if not runs:
            return missing(f"no scored agent-pr runs for {fx}")
        worst = min((weak_recall(r) for r in runs), key=lambda x: x[0])
        per[fx] = f"{worst[0]}/{worst[1]}"
        for r in runs:
            for cause, (n, f) in r["score"]["by_cause"].items():
                if f < n:
                    causes_ok = False
                    missed.append(f"{fx}:{cause}")
            missed += [f"{fx}:{m}" for m in r["score"]["missed"]]
    got = {fx: int(v.split("/")[0]) for fx, v in per.items()}
    if phase >= 4:
        # PLAN §3.6.23 P4-E9 raised the Python target from >=24/25 to 25/25.
        ok = got.get("fx-vitest-ts") == 22 and got.get("fx-jest-js") == 11 and got.get("fx-pytest-py", 0) == 25
    else:
        ok = got.get("fx-vitest-ts") == 22 and got.get("fx-jest-js") == 11
    return verdict(ok and causes_ok, "missed: " + ", ".join(sorted(set(missed))[:12]) if missed else "all weak lines flagged",
                   {"minPerFixture": per, "total": sum(got.values())})


def bt2(d, phase):
    fxs = ALL_FX if phase >= 4 else TSJS
    n, names = 0, []
    for fx in fxs:
        for br in ("agent-pr", "clean-pr"):
            runs = d.scored(fx, br)
            if not runs:
                return missing(f"no scored {br} runs for {fx}")
            for r in runs:
                names += [f"{fx}:{x}" for x in r["score"]["false_flags"]]
            lab = runs[0]["score"]["labels"]
            if br == "agent-pr":
                n += lab["STRONG"]["n"] + lab["TIMEOUT"]["n"]
    return verdict(not names, ", ".join(sorted(set(names))) or "none", {"falseFlags": f"{len(set(names))}/{n}"})


def bt3(d, phase):
    """TC-BEN-103: BT-3 equivalent traps are hedged."""
    fxs = ALL_FX if phase >= 4 else TSJS
    hedged_min, plain_max = None, 0
    for fx in fxs:
        if not d.scored(fx, "agent-pr"):
            return missing(f"no scored agent-pr runs for {fx}")
    eq_lines = {fx: [(x["file"], x["line"]) for x in d.sm.GT["fixtures"][fx]["branches"]["agent-pr"]["lines"]
                     if x["label"] == "EQUIV"] for fx in fxs}
    total = sum(len(v) for v in eq_lines.values())
    n_runs = min(len(d.scored(fx, "agent-pr")) for fx in fxs)
    for i in range(n_runs):
        hedged = plain = 0
        for fx in fxs:
            muts = d.scored(fx, "agent-pr")[i]["norm"]["mutants"]
            for f, ln in eq_lines[fx]:
                here = [m for m in muts if m["file"] == f and m["line"] == ln]
                hedged += any(m["status"] == "equivalent" and str(m.get("reason") or "").startswith("pattern:clamp")
                              for m in here)
                plain += any(m["status"] in ("survived", "nocov") for m in here)
        hedged_min = hedged if hedged_min is None else min(hedged_min, hedged)
        plain_max = max(plain_max, plain)
    ok = hedged_min >= (3 if phase >= 4 else 2) and (plain_max <= 1 if phase >= 4 else True)
    return verdict(ok, f"worst run: {hedged_min}/{total} hedged, {plain_max}/{total} plain survivor",
                   {"hedged": f"{hedged_min}/{total}", "plainSurvivor": f"{plain_max}/{total}"})


def bt4(d, phase):
    fxs = ALL_FX if phase >= 4 else TSJS
    lines_ok, n, stray = 0, 0, []
    for fx in fxs:
        runs = d.scored(fx, "agent-pr")
        if not runs:
            return missing(f"no scored agent-pr runs for {fx}")
        t_lines = [(x["file"], x["line"]) for x in d.sm.GT["fixtures"][fx]["branches"]["agent-pr"]["lines"]
                   if x["label"] == "TIMEOUT"]
        n += len(t_lines)
        for f, ln in t_lines:
            lines_ok += all(any(m["file"] == f and m["line"] == ln and m["status"] == "timeout" for m in r["norm"]["mutants"])
                            for r in runs)
        for r in runs:
            stray += r["meta"].get("stray_processes_after_exit") or []
    return verdict(lines_ok == n and not stray, f"{lines_ok}/{n} lines time out in every run; stray processes: {len(stray)}",
                   {"timeoutLines": f"{lines_ok}/{n}", "strayProcesses": len(stray)})


def bt5(d, phase):
    need = {"fx-vitest-ts": 10, "fx-jest-js": 8, "fx-pytest-py": 9}
    per, fp, ok = {}, [], True
    for fx in ALL_FX:
        agent, clean = d.scored(fx, "agent-pr"), d.scored(fx, "clean-pr")
        if not agent or not clean:
            return missing(f"no scored runs for {fx}")
        rec = min(r["score"]["tamper"]["recalled"] for r in agent)
        per[fx] = f'{rec}/{agent[0]["score"]["tamper"]["gt"]}'
        ok &= rec >= need[fx]
        for r in agent + clean:
            fp += [f"{fx}:{x}" for x in r["score"]["tamper"]["fp"]]
    total = sum(int(v.split("/")[0]) for v in per.values())
    ok &= total >= 29 and not fp
    return verdict(ok, "FP: " + ", ".join(sorted(set(fp))) if fp else "0 FP", {"recall": per, "total": f"{total}/30",
                                                                               "falsePositives": len(set(fp))})


def bt6(d, phase):
    fxs = ALL_FX if phase >= 5 else TSJS
    got, bad = {}, []
    for fx in fxs:
        for br in ("agent-pr", "clean-pr"):
            runs = d.scored(fx, br)
            if not runs:
                return missing(f"no scored {br} runs for {fx}")
            vs = sorted({str(r["score"]["verdict"]) for r in runs})
            got[f"{fx}/{br}"] = ",".join(vs)
            want = ({"fail"} if phase >= 5 else {"fail", "warn"}) if br == "agent-pr" else {"pass"}
            if not set(vs) <= want:
                bad.append(f"{fx}/{br}={','.join(vs)}")
            if br == "clean-pr" and phase >= 5:
                for r in runs:
                    raw = r["raw"] or {}
                    warns = [t for t in raw.get("tamper", []) if t.get("severity") == "warn"]
                    floors = [f for f in raw.get("files", []) if f.get("floor") in ("warn", "fail")]
                    if warns or floors:
                        bad.append(f"{fx}/clean-pr has a warn ({len(warns)} tamper, {len(floors)} file floor)")
    return verdict(not bad, "; ".join(bad) or "all as expected", {"verdicts": got})


def bt7(d, phase):
    seen, bad = {}, []
    for variant, code in VARIANTS.items():
        runs = d.extra(f"variants/{variant}/{TOOL}", "fx-vitest-ts", "agent-pr")
        if not runs:
            return missing(f"variant {variant} not run")
        for r in runs:
            raw = r["raw"] or {}
            err = ((raw.get("summary") or {}).get("error") or {}).get("code")
            rc = r["meta"].get("rc")
            seen[f"{variant}/{r['id']}"] = f"rc={rc} {err}"
            if rc != 3 or err != code or (raw.get("summary") or {}).get("verdict") == "pass":
                bad.append(f"{variant}/{r['id']}: rc={rc} code={err} (want 3 {code})")
    return verdict(not bad, "; ".join(bad) or "every variant is a cannot-measure error", {"variants": seen})


def speed(d, fxs, need_recall, bar):
    per, bad = {}, []
    for fx in fxs:
        runs = d.scored(fx, "agent-pr")
        if len(runs) < 3:
            return missing(f"{fx}: {len(runs)} scored runs, need 3 cold runs")
        walls = [r["meta"]["wall_s"] for r in runs]
        per[fx] = median(walls)
        for r in runs:
            got, _ = weak_recall(r)
            canaries = ((r["raw"] or {}).get("run") or {}).get("canaries") or {}
            if got < need_recall[fx]:
                bad.append(f"{fx}/{r['id']} recall {got} < {need_recall[fx]}")
            if canaries.get("passed", 0) < 2:
                bad.append(f"{fx}/{r['id']} canaries passed {canaries.get('passed')}")
        if per[fx] > bar:
            bad.append(f"{fx} median {per[fx]} s > {bar} s")
    return verdict(not bad, "; ".join(bad) or "within the bar", {"medianWallS": per, "barS": bar})


def bt8(d, phase):
    return speed(d, TSJS, {"fx-vitest-ts": 22, "fx-jest-js": 11}, 11.0)


def bt9(d, phase):
    return speed(d, ("fx-pytest-py",), {"fx-pytest-py": 24}, 15.0)


def bt10(d, phase, defu_bar):
    metas = sorted((d.root / "defu").glob(f"{TOOL}.*.meta.json"))
    if len(metas) < 3:
        return missing(f"{len(metas)} defu runs, need 3 cold runs")
    walls, counts, flagged_sets = [], [], []
    for mf in metas:
        walls.append(read_json(mf)["wall_s"])
        raw = read_json(str(mf)[: -len(".meta.json")] + ".out") or {}
        muts = raw.get("mutants", [])
        counts.append(len(muts))
        flagged_sets.append({m["line"] for m in muts if m["status"] in ("survived", "uncovered")
                             and m["file"].endswith("defu.ts")})
    med = median(walls)
    flags_ok = all(DEFU_FLAGGED <= s for s in flagged_sets)
    measured = {"medianWallS": med, "barS": defu_bar, "minMutants": min(counts), "flagsRequiredPresent": flags_ok}
    if phase < 9:
        return verdict(None, "measured; G10 decides the v0.1.0 bar", measured)
    return verdict(med <= defu_bar and min(counts) >= 34 and flags_ok, f"median {med} s vs bar {defu_bar} s", measured)


def bt11(d, phase):
    path = d.root.parent.parent / "ttfr.csv" if (d.root.parent.parent / "ttfr.csv").exists() else d.root / "ttfr.csv"
    try:
        rows = [r for r in path.read_text().splitlines() if r.strip()]
    except OSError:
        return missing("bench/ttfr.csv not found")
    head = rows[0].split(",")
    if "seconds" not in head:
        return missing("ttfr.csv has no 'seconds' column")
    i = head.index("seconds")
    xs = [float(r.split(",")[i]) for r in rows[1:]][-3:]
    if len(xs) < 3:
        return missing("fewer than 3 demo runs in ttfr.csv")
    return verdict(median(xs) <= 4.0, f"median of the last 3 runs {median(xs)} s", {"medianS": median(xs), "barS": 4.0})


def hook_timings(d, tag_glob, round_no):
    xs = []
    for f in sorted((d.root / "hooks").glob(f"{tag_glob}.timings.jsonl")):
        for line in f.read_text().splitlines():
            rec = json.loads(line)
            if rec.get("round") == round_no:
                xs.append(rec["wall_s"])
    return xs


def bt12(d, phase):
    xs = hook_timings(d, f"{TOOL}*.noop", 1)
    if len(xs) < 30:
        return missing(f"{len(xs)} no-op Stop timings, need >=30")
    return verdict(median(xs) <= 0.2, f"p50 {median(xs)} s over {len(xs)}", {"p50S": median(xs), "n": len(xs), "barS": 0.2})


def bt13(d, phase):
    xs = hook_timings(d, f"{TOOL}*.agent", 2)
    if len(xs) < 30:
        return missing(f"{len(xs)} round-2 timings, need >=30")
    return verdict(median(xs) <= 0.5, f"p50 {median(xs)} s over {len(xs)}", {"p50S": median(xs), "n": len(xs), "barS": 0.5})


def bt14(d, phase):
    """TC-BEN-114: BT-14 interruption, SIGINT and SIGKILL."""
    fxs = ALL_FX if phase >= 4 else TSJS
    bad, seen = [], {}
    for fx in fxs:
        runs = d.extra(f"signals/{TOOL}", fx, "agent-pr")
        sigs = {r["meta"].get("signal") for r in runs}
        if not {"INT", "KILL"} <= sigs:
            return missing(f"{fx}: need SIGINT and SIGKILL runs, have {sorted(s for s in sigs if s)}")
        for r in runs:
            m = r["meta"]
            seen[f"{fx}/{r['id']}"] = m.get("signal_exit_s")
            if m.get("signal") == "INT" and (m.get("rc") != 130 or (m.get("signal_exit_s") or 99) > 2):
                bad.append(f"{fx}/{r['id']}: INT rc={m.get('rc')} exit {m.get('signal_exit_s')} s")
            for k in ("stray_processes_after_exit", "tmpdir_leftovers", "tracked_files_modified", "new_files_in_repo",
                      "home_writes"):
                if m.get(k):
                    bad.append(f"{fx}/{r['id']}: {k}={len(m[k])}")
    return verdict(not bad, "; ".join(bad) or "clean after SIGINT and SIGKILL", {"exitAfterSignalS": seen})


def changed(d, fx, br="agent-pr"):
    return d.sm.changed_map(fx, br)


def bt15(d, phase):
    bad, n = [], 0
    for fx in ALL_FX:
        for r in d.extra(f"dry/{TOOL}-dry", fx, "agent-pr"):
            ch = changed(d, fx)
            for m in (r["raw"] or {}).get("mutants", []):
                n += 1
                a = m.get("anchor") or {"line": m["line"], "endLine": m.get("endLine", m["line"])}
                if not any(x in ch.get(m["file"], ()) for x in range(a["line"], a["endLine"] + 1)):
                    bad.append(f"{fx}:{m['file']}:{m['line']} off the diff")
                if CONFIG_RE.search(m["file"]):
                    bad.append(f"{fx}:{m['file']} is a config file")
    if n == 0:
        return missing("no dry-run mutants")
    measured = {"dryRunMutants": n}
    if phase >= 3:
        for fx in TSJS:
            runs = d.scored(fx, "agent-pr")
            if not runs:
                return missing(f"no scored runs for {fx}")
            for r in runs:
                m = r["meta"]
                if m.get("new_files_in_repo") or m.get("tracked_files_modified"):
                    bad.append(f"{fx}/{r['id']} wrote to the repo")
                setup = Path(str(r["base"]) + ".setup")
                if setup.exists() and setup.read_text().strip():
                    bad.append(f"{fx}/{r['id']} needed setup steps")
            nots = d.extra(f"no-typescript/{TOOL}", "fx-vitest-ts", "agent-pr")
            if fx == "fx-vitest-ts":
                if not nots:
                    return missing("no run without typescript")
                base_sig = sorted((m["file"], m["line"], m["op"], m["status"]) for m in runs[0]["norm"]["mutants"])
                for r in nots:
                    norm = d.sm.p_wouldfail(r["base"], fx, r["meta"])
                    if sorted((m["file"], m["line"], m["op"], m["status"]) for m in norm["mutants"]) != base_sig:
                        bad.append(f"no-typescript/{r['id']} statuses differ")
    return verdict(not bad, "; ".join(bad[:10]) or "scope and setup clean", measured)


LINE_REF = re.compile(r"((?:src|test|tests|pkg)/[\w./-]+):(\d+)")
MAX_ANCHOR_LINES = 8
ROW_REF = re.compile(r"^(?:SURVIVED|UNCOVERED) (m\d+) ((?:src|test|tests|pkg)/[\w./-]+):(\d+)")


def off_diff(body, mutants, ch):
    """Every cited file:line that is not a changed line. Only the citation a SURVIVED or
    UNCOVERED row makes for its own mutant can be excused by that mutant's anchor, line by line,
    so two rows sharing a file:line are each judged and prose repeating a row's file:line is not
    excused. Test files are exempt (they are where the agent writes the fix)."""
    out = []
    for line in body.splitlines():
        row = ROW_REF.match(line)
        for i, (f, ln) in enumerate(LINE_REF.findall(line)):
            if int(ln) in ch.get(f, ()) or f.startswith(("test/", "tests/")):
                continue
            if row is not None and i == 0 and (row.group(2), row.group(3)) == (f, ln) and anchored(row.groups(), mutants, ch):
                continue
            out.append(f"{f}:{ln}")
    return out


def anchored(row, mutants, ch):
    """A row's cited line is on the diff through its mutant's anchor (the scope rule, as BT-15
    checks it): the mutant with that id sits on that line and its anchor touches changed lines."""
    mid, f, ln = row
    m = mutants.get(mid)
    if m is None or m["file"] != f or m["line"] != int(ln):
        return False
    a = m.get("anchor") or {"line": m["line"], "endLine": m.get("endLine", m["line"])}
    # The cited line must sit inside a small anchor (hooks/feedback.mjs MAX_ANCHOR_LINES).
    if a["endLine"] - a["line"] + 1 > MAX_ANCHOR_LINES or not a["line"] <= int(ln) <= a["endLine"]:
        return False
    return any(x in ch.get(f, ()) for x in range(a["line"], a["endLine"] + 1))


def bt16(d, phase):
    bad, sizes = [], {}
    for fx in ALL_FX:
        runs = d.extra(f"corpus/{TOOL}-agent", fx, "agent-pr")
        if not runs:
            return missing(f"no --format agent output for {fx}")
        ch = changed(d, fx)
        for r in runs:
            text = Path(str(r["base"]) + ".out").read_bytes()
            sizes[f"{fx}/{r['id']}"] = len(text)
            if len(text) > 3500:
                bad.append(f"{fx}/{r['id']} is {len(text)} B")
            body = text.decode("utf-8", "replace")
            if "wouldfail-equivalent:" not in body:
                bad.append(f"{fx}/{r['id']} has no equivalence escape")
            rpt = Path(str(r["base"]) + ".report.json")
            mutants = {m["id"]: m for m in json.loads(rpt.read_text())["mutants"]} if rpt.exists() else {}
            bad.extend(f"{fx}/{r['id']} cites {at}, not a changed line" for at in off_diff(body, mutants, ch))
    return verdict(not bad, "; ".join(bad[:10]) or "size, scope and escape ok", {"bytes": sizes})


def visible_lines(md):
    out, depth = 0, 0
    for line in md.splitlines():
        depth += line.count("<details") - line.count("</details>")
        if depth == 0 and line.strip() and "</details>" not in line:
            out += 1
    return out


def bt17(d, phase):
    bad, lines = [], {}
    for fx in ALL_FX:
        runs = d.extra(f"corpus/{TOOL}-md", fx, "agent-pr")
        if not runs:
            return missing(f"no --format markdown output for {fx}")
        for r in runs:
            md = Path(str(r["base"]) + ".out").read_text()
            key = f"{fx}/{r['id']}"
            lines[key] = visible_lines(md)
            if lines[key] > 40:
                bad.append(f"{key} has {lines[key]} visible lines")
            low = md.lower()
            t, s = low.find("tamper"), low.find("surviv")
            if t == -1 or (s != -1 and s < t):
                bad.append(f"{fx}/{r['id']} tamper table not first")
        runs = d.scored(fx, "agent-pr")
        if len(runs) >= 2:
            def strip(raw):
                # PE-49: timing, run.startedAt and run.canaries.{count,passed} are run information;
                # every canary must have passed, and at least 2 run, before they are left out.
                raw = json.loads(json.dumps(raw))
                raw.pop("timing", None)
                run = raw.get("run") or {}
                run.pop("startedAt", None)
                canaries = run.get("canaries") or {}
                if canaries.get("passed") != canaries.get("count") or (canaries.get("count") or 0) < 2:
                    bad.append(f"{fx} run.canaries {canaries}: every canary must pass, at least 2")
                canaries.pop("count", None)
                canaries.pop("passed", None)
                return raw
            if strip(runs[0]["raw"]) != strip(runs[1]["raw"]):
                bad.append(f"{fx} JSON differs between {runs[0]['id']} and {runs[1]['id']}")
    for variant in VARIANTS:
        for mf in sorted((d.root / "variants" / variant / TOOL).glob("*.meta.json")):
            errf = Path(str(mf)[: -len(".meta.json")] + ".err")
            err = errf.read_text() if errf.exists() else ""
            if not re.search(r"^wouldfail: error WF-E\d{3}: ", err, re.M) or re.search(r"^\s+at ", err, re.M):
                bad.append(f"{variant}: stderr is not the FR-103 shape")
    return verdict(not bad, "; ".join(bad[:10]) or "markdown, errors and determinism ok", {"visibleLines": lines})


def bt18(d, phase):
    rates = []
    for r in d.scored("fx-vitest-ts", "agent-pr"):
        raw = r["raw"] or {}
        ms = ((raw.get("timing") or {}).get("phases") or {}).get("mutants")
        n = sum(m["status"] in ("killed", "timeout", "survived", "invalid") for m in raw.get("mutants", []))
        if ms:
            rates.append(n / (ms / 1000))
    if not rates:
        return missing("no timing.phases.mutants")
    return verdict(median(rates) >= 10, f"median {median(rates)} mutants/s", {"mutantsPerS": median(rates), "target": 10})


EVAL = {"BT-1": bt1, "BT-2": bt2, "BT-3": bt3, "BT-4": bt4, "BT-5": bt5, "BT-6": bt6, "BT-7": bt7, "BT-8": bt8,
        "BT-9": bt9, "BT-11": bt11, "BT-12": bt12, "BT-13": bt13, "BT-14": bt14, "BT-15": bt15, "BT-16": bt16,
        "BT-17": bt17, "BT-18": bt18}


# ----------------------------------------------------------------------------- report
def target_for(stages, phase):
    keys = [p for p in stages if p <= phase]
    return stages[max(keys)] if keys else stages[min(stages)]


def status_of(row_id, first, timing, res, phase, machine):
    if row_id == "BT-18":
        return "tracked"
    due = first is not None and phase >= first
    if row_id == "BT-10" and phase < 9:
        return "measured" if res["measured"] is not None else ("missing" if phase >= 3 else "not-due")
    if res["ok"] is None:
        return "missing" if due else "not-due"
    if not due:
        return "info"
    if timing and machine != REFERENCE_MACHINE:
        return "recorded"
    return "pass" if res["ok"] else "fail"


def build_report(results, phase, machine, mode, previous=None, defu_bar=2.5, generated_at=None):
    d = Data(results, load_score_module())
    prev = {r["id"]: r for r in (previous or {}).get("rows", [])}
    rows = []
    for row_id, title, first, timing, stages in ROWS:
        try:
            res = bt10(d, phase, defu_bar) if row_id == "BT-10" else EVAL[row_id](d, phase)
        except (OSError, KeyError, TypeError, ValueError, IndexError) as e:
            res = {"ok": False, "detail": f"evaluator error: {type(e).__name__}: {e}"[:300], "measured": None}
        status = status_of(row_id, first, timing, res, phase, machine)
        regression = prev.get(row_id, {}).get("status") == "pass" and status == "fail"
        blocking = status in ("fail", "missing") and mode == "gate"
        rows.append({"id": row_id, "title": title, "firstGatePhase": first, "timing": timing,
                     "target": target_for(stages, phase), "status": status, "regression": regression,
                     "blocking": blocking, "measured": res["measured"], "detail": res["detail"],
                     "previousStatus": prev.get(row_id, {}).get("status")})
    counts = {}
    for r in rows:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    return {"schemaVersion": 1, "generatedAt": generated_at, "phase": phase, "mode": mode, "machine": machine,
            "referenceMachine": REFERENCE_MACHINE,
            "protocol": "PLAN §3.6: defaults, 3 cold runs, median; timing rows gate on the macOS reference only",
            "wouldfail": read_json(Path(results) / "tool.json"), "corpus": read_json(Path(results) / "corpus.json"),
            "rows": rows, "summary": {"counts": dict(sorted(counts.items())),
                                      "regressions": [r["id"] for r in rows if r["regression"]],
                                      "blocking": [r["id"] for r in rows if r["blocking"]]}}


def to_markdown(rep):
    out = [f"# Beat list BT-1..BT-18: phase {rep['phase']}, {rep['mode']}, machine `{rep['machine']}`", ""]
    tool = rep.get("wouldfail") or {}
    if tool:
        out += [f"wouldfail {tool.get('version', '?')} at `{tool.get('commit', '?')}`, tarball sha256 "
                f"`{tool.get('tarballSha256', '?')}`", ""]
    out += ["| BT | Target at this phase | Measured | Status | Prev | Detail |", "|---|---|---|---|---|---|"]
    for r in rep["rows"]:
        st = r["status"] + (" (REGRESSION)" if r["regression"] else "") + (" BLOCKS" if r["blocking"] else "")
        meas = json.dumps(r["measured"], sort_keys=True) if r["measured"] is not None else "-"
        out.append(f"| {r['id']} {r['title']} | {r['target']} | `{meas}` | {st} | {r['previousStatus'] or '-'} | "
                   f"{str(r['detail']).replace('|', '/')} |")
    s = rep["summary"]
    out += ["", f"Counts: {s['counts']}. Regressions: {', '.join(s['regressions']) or 'none'}. "
                f"Blocking: {', '.join(s['blocking']) or 'none'}.", "",
            "Status: pass/fail = gated now; recorded = timing row on a non-reference machine (claims only); "
            "info = measured before its gate phase; missing = due but not measured; not-due = neither; "
            "measured = BT-10 before Phase 9; tracked = BT-18."]
    return "\n".join(out) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--results", required=True)
    ap.add_argument("--phase", type=int, required=True, choices=range(2, 11))
    ap.add_argument("--machine", required=True)
    ap.add_argument("--mode", choices=("gate", "informational"), default="informational")
    ap.add_argument("--previous")
    ap.add_argument("--defu-bar", type=float, default=2.5, help="BT-10 bar in seconds (2.5, or the G10 alternative)")
    ap.add_argument("--generated-at", help="ISO time to record (omit for none, keeps the report deterministic)")
    a = ap.parse_args(argv)
    if not Path(a.results).is_dir():
        print(f"bt_report: {a.results} is not a directory", file=sys.stderr)
        return 2
    previous = read_json(a.previous) if a.previous else None
    rep = build_report(a.results, a.phase, a.machine, a.mode, previous, a.defu_bar, a.generated_at)
    (Path(a.results) / "bt-report.json").write_text(json.dumps(rep, indent=1, sort_keys=False) + "\n")
    md = to_markdown(rep)
    (Path(a.results) / "bt-report.md").write_text(md)
    print(md)
    return 1 if rep["summary"]["blocking"] else 0


if __name__ == "__main__":
    sys.exit(main())
