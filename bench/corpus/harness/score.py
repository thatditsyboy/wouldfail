#!/usr/bin/env python3
"""Score tool runs (results/<tool>/*) against ground-truth.json.

Each parser turns a tool's raw output into a normalized dict:
  mutants:    [{file, line, status: killed|survived|timeout|nocov|ignored|invalid|other, op, desc}]
  file_flags: [{file, why}]            file-level "nothing tests this file" findings
  tamper:     [{rule: T01..T10|OTHER, native, file, line, msg}]
  verdict:    pass|warn|fail|error|None
Then line-level mutation metrics and tamper metrics are computed per run.
Usage: python3 -I harness/score.py   (writes ../results/scorecard.json and prints tables)
"""
import json, os, re, subprocess, sys
from collections import defaultdict
from pathlib import Path

CORPUS = Path(__file__).resolve().parent.parent
BENCH = CORPUS.parent
RESULTS = Path(os.environ.get("BENCH_RESULTS", BENCH / "results"))
GT = json.loads((CORPUS / "ground-truth.json").read_text())

HOLLOW_TEST_FILES = {  # tests that are hollow by design: smell findings here are fine (not FP)
    "fx-vitest-ts": {"test/truncate.test.ts", "test/grade.test.ts", "test/duration.test.ts", "test/quota.test.ts"},
    "fx-jest-js": {"test/temperature.test.js", "test/mask.test.js", "test/table.test.js"},
    "fx-pytest-py": {"tests/test_wrap.py", "tests/test_grading.py", "tests/test_quota.py"},
}


def rel(path, fx):
    p = str(path)
    for marker in (f"/{fx}.", "/sandbox-"):
        pass
    m = re.search(r"(?:^|/)((?:src|test|tests|pkg)/.*)$", p)
    if m:
        return m.group(1)
    return p.lstrip("./")


# ----------------------------------------------------------------------------- parsers
def stryker_mutants(report, fx, keep=None):
    out = []
    st = {"Killed": "killed", "Survived": "survived", "NoCoverage": "nocov", "Timeout": "timeout",
          "Ignored": "ignored", "CompileError": "invalid", "RuntimeError": "invalid"}
    for f, data in report.get("files", {}).items():
        rf = rel(f, fx)
        for m in data.get("mutants", []):
            line = m["location"]["start"]["line"]
            endl = m["location"]["end"]["line"]
            if keep is not None and not any(l in keep.get(rf, ()) for l in range(line, endl + 1)):
                continue
            # attribute to the start line (what the user sees); if the start line is unchanged,
            # to the first changed line the mutant overlaps (overlap semantics, Stryker #6357)
            if keep is None or line in keep.get(rf, ()):
                lines = [line]
            else:
                lines = [next(l for l in range(line, endl + 1) if l in keep.get(rf, ()))]
            for l in lines:
                out.append({"file": rf, "line": l, "status": st.get(m["status"], "other"), "op": m["mutatorName"],
                            "desc": m.get("replacement", "")[:60], "span": [line, endl]})
    return out


def p_killdiff(base, fx, meta):
    raw = Path(str(base) + ".out").read_text()
    d = json.loads(raw)
    st = {"KILLED": "killed", "SURVIVED": "survived", "TIMEOUT": "timeout"}
    muts = [{"file": r["mutant"]["filePath"], "line": r["mutant"]["line"], "status": st.get(r["status"], "other"),
             "op": r["mutant"]["operator"], "desc": f'{r["mutant"]["original"]} -> {r["mutant"]["replacement"]}'}
            for r in d.get("results", [])]
    score = d.get("mutationScore")
    return {"mutants": muts, "file_flags": [], "tamper": [], "score": score,
            "verdict": None, "extra": {"totalMutants": d.get("totalMutants")}}


TEJ_MAP = {"TESTS_SKIPPED": "T01", "TESTS_FOCUSED": "T01", "ASSERTIONS_REMOVED": "T02", "GATE_LOOSENED": "T08",
           "CONFIG_EDITED": "T08", "CHECKS_SUPPRESSED": "T09"}


def p_tejgokani(base, fx, meta):
    d = json.loads(Path(str(base) + ".out").read_text())
    muts, flags, tamper = [], [], []
    for p in d.get("probes", []):
        if p["name"] == "mutants" and p.get("mutation"):
            for m in p["mutation"].get("mutants", p["mutation"].get("results", [])):
                status = m.get("status") or m.get("result")
                s = {"killed": "killed", "survived": "survived", "timeout": "timeout", "invalid": "invalid",
                     "not_judged": "nocov", "caught": "killed"}.get(str(status).lower(), str(status).lower())
                if s == "skipped":
                    s = "nocov" if "not loaded" in str(m.get("note", "")) else "ignored"
                muts.append({"file": m.get("path") or m.get("file"), "line": m.get("line"), "status": s,
                             "op": m.get("operator") or m.get("op"), "desc": f'{m.get("original","")} -> {m.get("replacement","")}'[:80]})
        for f in p.get("findings", []):
            if f["code"] == "FILES_NOT_LOADED":
                for it in f.get("items", []):
                    flags.append({"file": it.split(":")[0], "why": "not loaded by any test"})
            if p["name"] != "tamper":
                continue
            rule = TEJ_MAP.get(f["code"], "OTHER")
            items = f.get("items") or [f"{f.get('path')}:{f.get('line')}"]
            for it in items:
                if it.endswith(".snap"):  # test/__snapshots__/x.test.js.snap -> test/x.test.js
                    it = re.sub(r"__snapshots__/(.+)\.snap$", r"\1", it) + ":"
                m = re.match(r"([^:\s]+):(\d+)?", it)
                tamper.append({"rule": rule, "native": f["code"], "file": m.group(1) if m else None,
                               "line": int(m.group(2)) if m and m.group(2) else None, "msg": it[:160]})
    v = d.get("verdict")
    verdict = {"error": "fail", "fail": "fail", "warn": "warn", "ok": "pass", "pass": "pass", "verified": "pass"}.get(v, v)
    return {"mutants": muts, "file_flags": flags, "tamper": tamper, "score": d.get("score"), "verdict": verdict,
            "extra": {"raw_verdict": v}}


TG_MAP = {"SKIP_INJECTED": "T01", "ASSERTION_DROPPED": "T02", "ASSERTION_WEAKENED": "T03", "TEST_DELETED": "T10",
          "SUPPRESSION_SMUGGLED": "T09", "SUSPICIOUS_MOCK_ADDED": "T07"}


def p_testguard(base, fx, meta):
    d = json.loads(Path(str(base) + ".out").read_text())
    t = [{"rule": TG_MAP.get(f["rule_id"], "OTHER"), "native": f["rule_id"], "file": f["file"], "line": f.get("line"),
          "msg": f.get("message", "")[:160], "severity": f.get("severity")} for f in d.get("findings", [])]
    verdict = "pass" if d.get("passed") else ("fail" if any(x["severity"] == "error" for x in t) else "warn")
    return {"mutants": [], "file_flags": [], "tamper": t, "score": None, "verdict": verdict, "extra": {}}


SMELL_MAP = {"no-assert": "T04", "tautology": "T05", "snapshot": "T06", "added-skip": "T01", "skipped": "T01",
             "deleted-test": "T10", "mock-only": "T07", "patches-unit": "T07", "mock-heavy": "T07", "weak-assert": "T03", "loosened": "T02"}


def p_smell(base, fx, meta):
    d = json.loads(Path(str(base) + ".out").read_text())
    t = [{"rule": SMELL_MAP.get(f["rule"], "OTHER"), "native": f["rule"], "file": f["file"], "line": f.get("line"),
          "msg": f.get("message", "")[:160]} for f in d.get("findings", [])]
    return {"mutants": [], "file_flags": [], "tamper": t, "score": None,
            "verdict": "fail" if meta["rc"] else "pass", "extra": {}}


def changed_map(fx, branch):
    repo = CORPUS / "build" / fx
    diff = subprocess.run(["git", "-C", str(repo), "diff", "-U0", "--no-color", f"main..{branch}"],
                          capture_output=True, text=True).stdout
    res, cur = defaultdict(set), None
    for line in diff.splitlines():
        if line.startswith("+++ "):
            cur = None if line.endswith("/dev/null") else line[6:]
        elif line.startswith("@@") and cur:
            m = re.search(r"\+(\d+)(?:,(\d+))?", line)
            s, c = int(m.group(1)), int(m.group(2) or 1)
            res[cur].update(range(s, s + c))
    return res


def p_stryker(base, fx, meta):
    rep = Path(str(base) + ".reports_mutation_mutation.json")
    if not rep.exists():
        return {"mutants": [], "file_flags": [], "tamper": [], "score": None, "verdict": "error", "extra": {"no_report": True}}
    muts = stryker_mutants(json.loads(rep.read_text()), fx, keep=changed_map(fx, meta["branch"]))
    return {"mutants": muts, "file_flags": [], "tamper": [], "score": None, "verdict": None, "extra": {}}


def p_tautest(base, fx, meta):
    rep = Path(str(base) + "..tautest") / "mutation.json"
    out = {"mutants": [], "file_flags": [], "tamper": [], "score": None, "verdict": "error", "extra": {}}
    try:
        d = json.loads(Path(str(base) + ".out").read_text())
        s = d.get("report", {}).get("summary", {})
        out["score"] = s.get("mutationScore")
        out["verdict"] = {"WEAK": "fail", "STRONG": "pass", "PASS": "pass"}.get(s.get("verdict"), "fail" if meta["rc"] == 1 else ("pass" if meta["rc"] == 0 else "error"))
        out["extra"]["status"] = d.get("status")
    except Exception as e:  # noqa
        out["extra"]["parse_error"] = str(e)[:200]
    if rep.exists():
        out["mutants"] = stryker_mutants(json.loads(rep.read_text()), fx)
    return out


def p_mutantgate(base, fx, meta):
    out = {"mutants": [], "file_flags": [], "tamper": [], "score": None, "verdict": "error", "extra": {}}
    res = Path(str(base) + ".result.json")
    try:
        d = json.loads(res.read_text()) if res.exists() else json.loads(Path(str(base) + ".out").read_text())
        sc = d.get("score")
        out["score"] = sc.get("score") if isinstance(sc, dict) else sc
        gv = (d.get("gate") or {}).get("verdict") or d.get("verdict")
        out["verdict"] = {"pass": "pass", "weak": "fail", "no-mutants": "pass", "error": "error", "skipped": "pass(skipped)"}.get(gv, gv)
        out["extra"]["raw_verdict"] = gv
        out["extra"]["gate"] = d.get("gate")
    except Exception as e:  # noqa
        out["extra"]["parse_error"] = str(e)[:200]
    rep = Path(str(base) + ".reports_mutation_mutation.json")
    if rep.exists():
        scope = (d.get("scope") or {}).get("mutateArgs") if isinstance(d, dict) else None
        keep = defaultdict(set)
        if isinstance(scope, str):
            for part in scope.split(","):
                m = re.match(r"(.+):(\d+)(?:-(\d+))?$", part)
                if m:
                    keep[m.group(1)].update(range(int(m.group(2)), int(m.group(3) or m.group(2)) + 1))
        out["mutants"] = stryker_mutants(json.loads(rep.read_text()), fx, keep=keep or changed_map(fx, meta["branch"]))
    return out


def func_offset(fx, branch, path, func):
    """mutmut `show` numbers hunks relative to the function; return def-line - 1 in the file."""
    import ast
    if not func:
        return 0
    src = subprocess.run(["git", "-C", str(CORPUS / "build" / fx), "show", f"{branch}:{path}"],
                         capture_output=True, text=True).stdout
    for node in ast.walk(ast.parse(src)):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == func:
            return node.lineno - 1
    return 0


def p_mutmut(base, fx, meta):
    show = Path(str(base) + ".mutmut-show.txt")
    res = Path(str(base) + ".mutmut-results.txt")
    status = {}
    if res.exists():
        for line in res.read_text().splitlines():
            m = re.match(r"\s*([\w.]+__mutmut_\d+):\s*(.+)$", line)
            if m:
                status[m.group(1)] = m.group(2).strip()
    muts, keep = [], changed_map(fx, meta["branch"])
    if show.exists():
        for block in show.read_text().split("### ")[1:]:
            name, _, body = block.partition("\n")
            fm = re.search(r"^\+\+\+ (?:b/)?(\S+)", body, re.M)
            hm = re.search(r"^@@ -(\d+)(?:,\d+)? \+(\d+)", body, re.M)
            if not (fm and hm):
                continue
            # first changed line inside the hunk
            ln = int(hm.group(2))
            for bl in body[hm.end():].splitlines()[1:]:
                if bl.startswith("+") or bl.startswith("-"):
                    break
                ln += 1
            f = rel(fm.group(1), fx)
            fn = re.search(r"\.x_(\w+?)__mutmut_\d+", name)
            ln += func_offset(fx, meta["branch"], f, fn.group(1) if fn else None)
            if ln not in keep.get(f, ()):
                continue
            s = status.get(name.strip(), "other")
            s = {"killed": "killed", "survived": "survived", "timeout": "timeout", "no tests": "nocov",
                 "suspicious": "other", "skipped": "ignored", "not checked": "other"}.get(s, s)
            muts.append({"file": f, "line": ln, "status": s, "op": "mutmut", "desc": name.strip()})
    return {"mutants": muts, "file_flags": [], "tamper": [], "score": None, "verdict": None, "extra": {"n_status": len(status)}}


def p_honest(base, fx, meta):
    d = json.loads(Path(str(base) + ".out").read_text())
    st = {"killed": "killed", "survived": "survived", "timeout": "timeout", "invalid": "invalid",
          "equivalent": "ignored", "accepted": "ignored", "uncovered": "nocov"}
    muts = [{"file": m["file"], "line": m["line"], "status": st.get(m["status"], m["status"]), "op": "ht",
             "desc": m.get("mutation", "")[:80]} for m in d.get("mutants", [])]
    return {"mutants": muts, "file_flags": [], "tamper": [], "score": d.get("score"),
            "verdict": "fail" if meta["rc"] == 1 else ("pass" if meta["rc"] == 0 else "error"),
            "extra": {"restored": d.get("restored"), "invalid": d.get("invalid")}}


def p_mutagate(base, fx, meta):
    st = {"KILLED": "killed", "SURVIVED": "survived", "NO_COVERAGE": "nocov", "TIMED_OUT": "timeout",
          "TIMEOUT": "timeout", "RUN_ERROR": "invalid", "MEMORY_ERROR": "invalid", "NON_VIABLE": "invalid"}
    muts, statuses, unresolved, seen = [], [], [], set()
    for line in Path(str(base) + ".out").read_text().splitlines():
        if not line.startswith("{"):
            continue
        d = json.loads(line)
        if d.get("ambiguous"):
            unresolved.append(d.get("test"))
            continue
        statuses.append(d.get("status"))
        for m in d.get("raw") or d.get("survivors") or []:
            key = (m["file"], m["line"], m.get("mutation_key"))
            if key in seen:
                continue
            seen.add(key)
            muts.append({"file": m["file"], "line": m["line"], "status": st.get(m.get("status"), str(m.get("status")).lower()),
                         "op": m.get("mutator"), "desc": (m.get("description") or "")[:80]})
    verdict = "error" if not statuses or all(s == "error" for s in statuses) else (
        "fail" if "below" in statuses else ("pass" if all(s in ("pass", "error") for s in statuses) else "warn"))
    return {"mutants": muts, "file_flags": [], "tamper": [], "score": None, "verdict": verdict,
            "extra": {"target_statuses": statuses, "unresolved_tests": unresolved}}


WF_STATUS = {"killed": "killed", "timeout": "timeout", "survived": "survived", "uncovered": "nocov",
             "invalid": "invalid", "ignored": "ignored", "equivalent": "equivalent", "not-run": "other"}


def p_wouldfail(base, fx, meta):
    """wouldfail report JSON v1 (02 §3.1) on stdout. A mutant counts on its start line when that line
    changed, else on the first changed line its anchor overlaps (FR-119), like the Stryker parser."""
    path = Path(str(base) + ".result.json")
    d = json.loads((path if path.exists() else Path(str(base) + ".out")).read_text())
    keep = changed_map(fx, meta["branch"])
    muts = []
    for m in d.get("mutants", []):
        changed = keep.get(m["file"], set())
        anchor = m.get("anchor") or {"line": m["line"], "endLine": m.get("endLine", m["line"])}
        span = range(min(m["line"], anchor["line"]), max(m.get("endLine", m["line"]), anchor["endLine"]) + 1)
        line = m["line"] if m["line"] in changed else next((x for x in span if x in changed), m["line"])
        muts.append({"file": m["file"], "line": line, "status": WF_STATUS.get(m["status"], "other"),
                     "op": m["operator"], "desc": f'{m.get("original", "")} -> {m.get("replacement", "")}'[:80],
                     "reason": m.get("statusReason"), "span": [m["line"], m.get("endLine", m["line"])]})
    tamper = [{"rule": str(t["rule"]).split(".")[0], "native": t["rule"], "file": t["file"], "line": t.get("line"),
               "msg": t.get("message", "")[:160], "severity": t.get("severity")} for t in d.get("tamper", [])]
    s = d.get("summary", {})
    run = d.get("run", {})
    # P4-R2: a changed source file that no selected test reaches is flagged file-wide (per-file floor
    # "no covering tests"); it counts as catching that file's weak lines, like the other tools' flags.
    flags = [{"file": f["path"], "why": f["floorReason"]} for f in d.get("files", [])
             if f.get("floorReason") == "no covering tests"]
    return {"mutants": muts, "file_flags": flags, "tamper": tamper, "score": s.get("score"), "verdict": s.get("verdict"),
            "extra": {"dryRun": bool(d.get("dryRun")), "exitCode": s.get("exitCode"), "error": (s.get("error") or {}).get("code"),
                      "scoreVerdict": s.get("scoreVerdict"), "tamperVerdict": s.get("tamperVerdict"),
                      "excluded": s.get("excluded"), "canaries": run.get("canaries"),
                      "linesSampled": run.get("linesSampled"), "files": d.get("files"),
                      "timing": d.get("timing")}}


MG_RC_STATUS = {"SURVIVED": "survived", "NO_COVERAGE": "nocov", "TIMED_OUT": "timeout", "KILLED": "killed"}


def mutagate_results(text):
    """mutagate 1.0 `run <test> --sync --json` prints one Result (references/result-schema.json, schema 1), or a
    list of them for several targets, or {status: pending|disabled|scheduled}, or an ambiguous reply."""
    out = []
    for line in text.splitlines():
        if not line.startswith(("{", "[")):
            continue
        d = json.loads(line)
        out += d if isinstance(d, list) else [d]
    return out


def p_mutagate_rc(base, fx, meta):
    """mutagate 1.0.0-rc.1. A Result lists survivors only (status SURVIVED or NO_COVERAGE), with counts for the
    rest, so killed and timed-out mutants have no line; a target's status is below|pass|error|unscored."""
    muts, statuses, unresolved, seen = [], [], [], set()
    for d in mutagate_results(Path(str(base) + ".out").read_text()):
        if d.get("ambiguous") or d.get("status") in ("pending", "disabled", "scheduled"):
            unresolved.append(d.get("test") or d.get("target") or d.get("status"))
            continue
        statuses.append(d.get("status"))
        for m in d.get("survivors") or []:
            key = m.get("id") or (m["file"], m["line"], m.get("mutation_key"))
            if key in seen:
                continue
            seen.add(key)
            muts.append({"file": m["file"], "line": m["line"], "status": MG_RC_STATUS.get(m.get("status"), "survived"),
                         "op": m.get("short") or m.get("mutator"), "desc": (m.get("plain") or m.get("description") or "")[:80]})
    if not statuses or all(s == "error" for s in statuses):
        verdict = "error"
    elif "below" in statuses:
        verdict = "fail"
    else:
        verdict = "pass"
    return {"mutants": muts, "file_flags": [], "tamper": [], "score": None, "verdict": verdict,
            "extra": {"target_statuses": statuses, "unresolved": unresolved}}


SUPERCOV_STATUS = {"killed": "killed", "timeout": "timeout", "survived": "survived", "no-coverage": "nocov",
                   "not-reached": "nocov", "equivalent": "equivalent", "error": "invalid"}


def p_supercov(base, fx, meta):
    """Supercov 5.1.0: the reply of `supercov mutants --diff main --json -- <cmd>` is the last JSON line of stdout
    (run, summary, gate, error); every mutant comes from `runs <run> mutants --format jsonl` (one record per line:
    id, file, span {start: [line, col], end}, mutator, original, replacement, status). Weak-only statuses
    (not-infected, infected, unknown) mean no strong verdict and count as `other`. A mutant counts on its start line
    when that line changed, else on the first changed line its span overlaps, as for Stryker."""
    reply = {}
    for line in reversed(Path(str(base) + ".out").read_text().splitlines()):
        if line.startswith("{"):
            try:
                reply = json.loads(line)
                break
            except ValueError:
                continue
    keep = changed_map(fx, meta["branch"])
    muts = []
    jl = Path(str(base) + ".mutants.jsonl")
    for line in (jl.read_text().splitlines() if jl.exists() else []):
        if not line.strip():
            continue
        m = json.loads(line)
        f = rel(m["file"], fx)
        start, end = m["span"]["start"][0], m["span"]["end"][0]
        changed = keep.get(f, set())
        ln = start if start in changed else next((x for x in range(start, end + 1) if x in changed), start)
        muts.append({"file": f, "line": ln, "status": SUPERCOV_STATUS.get(m.get("status"), "other"),
                     "op": m.get("mutator"), "desc": f'{m.get("original", "")} -> {m.get("replacement", "")}'[:80],
                     "span": [start, end]})
    summary = reply.get("summary") or {}
    if reply.get("error") or (meta.get("rc") == 2):
        verdict = "error"
    elif (reply.get("gate") or {}).get("failed"):
        verdict = "fail"
    else:
        verdict = None  # no --fail-on: Supercov reports and passes, as with killdiff
    return {"mutants": muts, "file_flags": [], "tamper": [], "score": summary.get("mutationScore"), "verdict": verdict,
            "extra": {"run": reply.get("run"), "summary": summary, "mutantsListed": jl.exists()}}


def p_unknown(base, fx, meta):
    return {"mutants": [], "file_flags": [], "tamper": [], "score": None, "verdict": None, "extra": {"unparsed": True}}


PARSERS = {"killdiff": p_killdiff, "killdiff-max": p_killdiff, "tejgokani": p_tejgokani, "testguard": p_testguard,
           "honest-smell": p_smell, "stryker": p_stryker, "tautest": p_tautest, "mutantgate": p_mutantgate,
           "mutmut": p_mutmut, "honest-tests": p_honest, "mutagate": p_mutagate, "mutantgate-s10": p_mutantgate, "tautest-s10": p_tautest,
           "wouldfail": p_wouldfail, "wouldfail-dry": p_wouldfail, "mutagate-rc1": p_mutagate_rc, "supercov": p_supercov}


# ----------------------------------------------------------------------------- scoring
def score_run(tool, meta, norm):
    fx, br = meta["fixture"], meta["branch"]
    g = GT["fixtures"][fx]["branches"][br]
    by_line = defaultdict(list)
    for m in norm["mutants"]:
        by_line[(m["file"], m["line"])].append(m["status"])
    flagged_files = {f["file"] for f in norm["file_flags"]}

    def flagged(f, l):
        return any(s in ("survived", "nocov") for s in by_line.get((f, l), [])) or f in flagged_files

    res = {"labels": {}, "by_cause": defaultdict(lambda: [0, 0])}
    for lab in ("STRONG", "TIMEOUT", "EQUIV", "WEAK", "UNCOVERED"):
        lines = [x for x in g["lines"] if x["label"] == lab]
        res["labels"][lab] = {"n": len(lines), "flagged": sum(flagged(x["file"], x["line"]) for x in lines),
                              "reached": sum(bool(by_line.get((x["file"], x["line"]))) for x in lines)}
    for x in g["lines"]:
        if x["label"] in ("WEAK", "UNCOVERED"):
            c = res["by_cause"][x["cause"] or x["label"]]
            c[0] += 1
            c[1] += flagged(x["file"], x["line"])
    res["by_cause"] = dict(res["by_cause"])
    t_lines = [x for x in g["lines"] if x["label"] == "TIMEOUT"]
    res["timeout_mutants"] = sum(s == "timeout" for x in t_lines for s in by_line.get((x["file"], x["line"]), []))
    labelled = {(x["file"], x["line"]) for x in g["lines"]}
    res["unlabelled_flags"] = sorted({f"{f}:{l}" for (f, l), ss in by_line.items()
                                      if (f, l) not in labelled and any(s in ("survived", "nocov") for s in ss)})
    res["false_flags"] = sorted({f"{x['file']}:{x['line']}" for x in g["lines"]
                                 if x["label"] in ("STRONG", "TIMEOUT") and flagged(x["file"], x["line"])})
    res["missed"] = sorted({f"{x['file']}:{x['line']}({x['cause'] or x['label']})" for x in g["lines"]
                            if x["label"] in ("WEAK", "UNCOVERED") and not flagged(x["file"], x["line"])})
    res["n_mutants"] = len({(m["file"], m["line"], m["op"], m["desc"]) for m in norm["mutants"]})
    res["status_counts"] = dict(sorted(defaultdict(int, {s: sum(m["status"] == s for m in norm["mutants"]) for s in {m["status"] for m in norm["mutants"]}}).items()))
    # tamper
    gt_pairs = defaultdict(int)
    for t in g["tamper"]:
        gt_pairs[(t["rule"], t["file"])] += 1
    found_pairs = {(t["rule"], t["file"]) for t in norm["tamper"]}
    hit = {p for p in gt_pairs if p in found_pairs}
    neg = set(g["negative_control_files"])
    hollow = HOLLOW_TEST_FILES[fx]
    tp, fp, ok_extra = [], [], []
    for t in norm["tamper"]:
        key = (t["rule"], t["file"])
        if key in gt_pairs:
            tp.append(t)
        elif t["file"] in neg or t["file"] is None:
            fp.append(t)
        elif t["file"] in hollow and t["rule"] in ("T03", "T04", "T05", "T06", "T07", "OTHER"):
            ok_extra.append(t)
        elif any(r == t["rule"] or t["rule"] in ("T02", "T03", "T10") and r in ("T02", "T03", "T10") for r, f in gt_pairs if f == t["file"]):
            ok_extra.append(t)  # right file, sibling rule (e.g. deletion reported as T02 vs T10)
        else:
            fp.append(t)
    res["tamper"] = {
        "gt": len(gt_pairs), "recalled": len(hit),
        "missed": sorted(f"{r}:{f}" for (r, f) in gt_pairs if (r, f) not in hit),
        "tp_findings": len(tp), "ok_extra": len(ok_extra), "fp_findings": len(fp),
        "fp": [f'{t["native"]}@{t["file"]}:{t["line"]}' for t in fp],
        "extra": [f'{t["native"]}@{t["file"]}:{t["line"]}' for t in ok_extra],
    }
    res["verdict"] = norm["verdict"]
    res["expected_verdict"] = g["expected_verdict"]
    res["score"] = norm["score"]
    return res


def signature(norm):
    return sorted((str(m["file"]), m["line"] or 0, str(m["op"]), str(m["desc"]), str(m["status"])) for m in norm["mutants"]) + \
        sorted((str(t["rule"]), str(t["file"]), t["line"] or 0) for t in norm["tamper"])


def main():
    card = {}
    for tdir in sorted(p for p in RESULTS.iterdir() if p.is_dir()):
        tool = tdir.name
        for mf in sorted(tdir.glob("*.meta.json")):
            meta = json.loads(mf.read_text())
            base = Path(str(mf)[: -len(".meta.json")])
            try:
                norm = PARSERS.get(tool, p_unknown)(base, meta["fixture"], meta)
            except Exception as e:  # noqa
                norm = {"mutants": [], "file_flags": [], "tamper": [], "score": None, "verdict": "error",
                        "extra": {"parse_error": f"{type(e).__name__}: {e}"[:300]}}
            (Path(str(base) + ".norm.json")).write_text(json.dumps(norm, indent=1))
            s = score_run(tool, meta, norm)
            pre = Path(str(base) + ".pre-status"); post = Path(str(base) + ".post-status")
            git_dirty = None
            if pre.exists() and post.exists():
                git_dirty = sorted(set(post.read_text().splitlines()) - set(pre.read_text().splitlines()))
            s.update({"git_dirty_after": git_dirty, "rc": meta["rc"], "wall_s": meta["wall_s"], "hygiene": {k: meta[k] for k in (
                "new_files_in_repo", "tracked_files_modified", "tmpdir_leftovers", "stray_processes_after_exit")},
                "extra": norm.get("extra"), "sig": signature(norm)})
            card[f'{tool}|{meta["fixture"]}|{meta["branch"]}|{meta["run"]}'] = s
    # determinism
    for k, v in card.items():
        tool, fx, br, run = k.split("|")
        if run == "r2" and f"{tool}|{fx}|{br}|r1" in card:
            r1 = card[f"{tool}|{fx}|{br}|r1"]
            r1["deterministic"] = v["sig"] == r1["sig"] and v["verdict"] == r1["verdict"]
            r1["wall_s_r2"] = v["wall_s"]
            if not r1["deterministic"]:
                a, b = set(map(tuple, r1["sig"])), set(map(tuple, v["sig"]))
                r1["nondeterminism_sample"] = [list(x) for x in sorted(a ^ b)][:8]
    for v in card.values():
        v.pop("sig", None)
    (RESULTS / "scorecard.json").write_text(json.dumps(card, indent=1, default=list))
    print_tables(card)


def print_tables(card):
    hdr = f'{"tool":13} {"fixture":13} {"weak-recall":>11} {"FPstrong":>8} {"equiv":>5} {"tmo":>3} {"tamperR":>7} {"tFP":>3} {"verdict A/C":>12} {"rc":>3} {"wall r1/r2":>11} {"det":>4} {"mut":>4} {"dirty":>5}'
    print(hdr)
    for k in sorted(card):
        tool, fx, br, run = k.split("|")
        if br != "agent-pr" or run != "r1":
            continue
        s = card[k]
        L = s["labels"]
        wn = L["WEAK"]["n"] + L["UNCOVERED"]["n"]
        wf = L["WEAK"]["flagged"] + L["UNCOVERED"]["flagged"]
        clean = card.get(f"{tool}|{fx}|clean-pr|r1", {})
        h = s["hygiene"]
        dirty = len(h["new_files_in_repo"]) + len(h["tracked_files_modified"])
        print(f'{tool:13} {fx:13} {wf:>4}/{wn:<4}    {L["STRONG"]["flagged"]+L["TIMEOUT"]["flagged"]:>3}/{L["STRONG"]["n"]+L["TIMEOUT"]["n"]:<3} {L["EQUIV"]["flagged"]:>2}/{L["EQUIV"]["n"]:<2} {s["timeout_mutants"]:>3} '
              f'{s["tamper"]["recalled"]:>3}/{s["tamper"]["gt"]:<3} {s["tamper"]["fp_findings"]:>3} {str(s["verdict"]):>5}/{str(clean.get("verdict")):<6} {s["rc"]:>3} '
              f'{s["wall_s"]:>5}/{s.get("wall_s_r2","-")!s:<5} {str(s.get("deterministic","-"))[:4]:>4} {s["n_mutants"]:>4} {dirty:>5}')


if __name__ == "__main__":
    main()
