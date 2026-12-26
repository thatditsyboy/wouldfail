#!/usr/bin/env python3
"""Study analysis (plan/study/protocol.md §5 and §7). Stdlib only, Python >= 3.9. Deterministic for a seed.

  analyze.py --results DIR --seed <studySeed> [--bootstrap 10000] [--out DIR]

Input layout (written by the study runner):
  DIR/prs.jsonl               one line per attempted PR: key, repo, group ("agent"|"control"), stratum, kind
                              ("primary"|"secondary"), agent, agentCommitShare, mergedAt, stars, language,
                              dropped (null or reason), wallA (s), a, n, b (report paths relative to DIR)
  DIR/audit/items.csv         item_id,item_type,pr_key,group,operator,language,fingerprint,rule,severity,is_clamp
  DIR/audit/labels.csv        the single rater's sheet (plan/study/audit-sheet-template.csv; OD-1)
  DIR/audit/relabel.csv       the blind re-label sheet (plan/study/relabel-sheet-template.csv), made by relabel.py
Reports are wouldfail JSON v1 plus the --no-bail fields of plan/study/no-bail-spec.md.
Output: OUT/analysis.json and OUT/analysis.md (OUT defaults to DIR).

Bootstrap p-values are percentile-based: p = min(1, 2 * min(share of replicates <= 0, share >= 0)).
"""
import argparse
import csv
import json
import math
import random
import re
import statistics
import sys
from pathlib import Path

SCORED = ("killed", "timeout", "survived", "uncovered")
CAUGHT = ("killed", "timeout")
SURVIVOR_LABELS = ("real-gap", "equivalent", "noise", "tool-error")
NOISE = ("equivalent", "noise")
NOT_REAL = ("equivalent", "noise", "tool-error")
SESOI = 0.05
NOISE_GATE = 0.30
MIN_MUTANTS = 5
FLAKY_DROP = 0.10


# ----------------------------------------------------------------------------- statistics
def wilson(k, n, z=1.959963984540054):
    if n == 0:
        return None
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0.0, c - h), 6), round(min(1.0, c + h), 6)]


def quantile(sorted_xs, q):
    if not sorted_xs:
        return None
    pos = q * (len(sorted_xs) - 1)
    lo, hi = math.floor(pos), math.ceil(pos)
    return sorted_xs[lo] + (sorted_xs[hi] - sorted_xs[lo]) * (pos - lo)


def bootstrap(clusters, stat, reps, rng):
    """Resample clusters with replacement; returns the sorted list of non-None replicate statistics."""
    out = []
    n = len(clusters)
    for _ in range(reps):
        v = stat([clusters[rng.randrange(n)] for _ in range(n)]) if n else None
        if v is not None:
            out.append(v)
    return sorted(out)


def summarize(est, reps):
    if est is None:
        return {"estimate": None}
    r = {"estimate": round(est, 6), "replicates": len(reps)}
    if reps:
        r["ci95"] = [round(quantile(reps, 0.025), 6), round(quantile(reps, 0.975), 6)]
        r["ci90"] = [round(quantile(reps, 0.05), 6), round(quantile(reps, 0.95), 6)]
        le = sum(x <= 0 for x in reps) / len(reps)
        ge = sum(x >= 0 for x in reps) / len(reps)
        r["p"] = round(min(1.0, 2 * min(le, ge)), 6)
    return r


def categories(ci95, ci90, sesoi=SESOI):
    """The four pre-fixed P2 labels (protocol §7.4). 'lower' and 'equivalent' can both hold."""
    out = []
    if ci95 and ci95[1] < 0:
        out.append("lower")
    if ci95 and ci95[0] > 0:
        out.append("higher")
    if ci90 and -sesoi <= ci90[0] and ci90[1] <= sesoi:
        out.append("equivalent")
    return out or ["inconclusive"]


def holm(pvals):
    """Holm-Bonferroni adjusted p-values, in input order (None stays None)."""
    idx = sorted((p, i) for i, p in enumerate(pvals) if p is not None)
    m, out, running = len(idx), [None] * len(pvals), 0.0
    for rank, (p, i) in enumerate(idx):
        running = max(running, min(1.0, (m - rank) * p))
        out[i] = round(running, 6)
    return out


RELABEL_SHARE = 0.15
RELABEL_MIN_DAYS = 5


def agreement(pairs, labels):
    """Share of (first, second) pairs with the same label, over pairs where both are in `labels`; Wilson CI."""
    pairs = [(a, b) for a, b in pairs if a in labels and b in labels]
    k = sum(a == b for a, b in pairs)
    return {"n": len(pairs), "agree": k, "share": round(k / len(pairs), 6) if pairs else None,
            "wilson95": wilson(k, len(pairs))}


def days_between(a, b):
    from datetime import datetime
    f = "%Y-%m-%dT%H:%M"
    try:
        ta, tb = datetime.strptime(a[:16], f), datetime.strptime(b[:16], f)
    except (TypeError, ValueError):
        return None
    return (tb - ta).total_seconds() / 86400


# ----------------------------------------------------------------------------- per-PR metrics
def read_json(p):
    return json.loads(Path(p).read_text())


def pattern_matches(rx, ids):
    return any(rx.search(i) for i in ids or ())


def pr_metrics(rec, root, exclude_ops=()):
    a = read_json(root / rec["a"])
    n = read_json(root / rec["n"]) if rec.get("n") else None
    b = read_json(root / rec["b"]) if rec.get("b") else None
    nmap = {m["fingerprint"]: m for m in (n or {}).get("mutants", [])}
    flaky = {m["fingerprint"] for m in a.get("mutants", []) if nmap and m["fingerprint"] in nmap
             and nmap[m["fingerprint"]]["status"] != m["status"]}
    muts = [m for m in a.get("mutants", []) if m["fingerprint"] not in flaky and m["operator"] not in exclude_ops]
    scored = [m for m in muts if m["status"] in SCORED]
    caught = sum(m["status"] in CAUGHT for m in scored)
    survived = [m for m in scored if m["status"] == "survived"]
    uncovered = sum(m["status"] == "uncovered" for m in scored)
    out = {"key": rec["key"], "scored": len(scored), "caught": caught, "survivedOps": [m["operator"] for m in survived],
           "uncovered": uncovered, "flaky": len(flaky),
           "flakyShare": len(flaky) / max(1, len(scored) + len(flaky)),
           "tamper": [(t["rule"].split(".")[0], t["severity"]) for t in a.get("tamper", [])], "tests": []}
    if n is not None:
        nscored = {fp: m for fp, m in nmap.items() if fp not in flaky and m["status"] in SCORED
                   and m["operator"] not in exclude_ops}
        for t in (n.get("run") or {}).get("changedTests", []):
            rx = re.compile(t["pattern"])
            reached = [m for m in nscored.values() if m["status"] != "uncovered" and pattern_matches(rx, m.get("coveringTests"))]
            kills = [m for m in reached if pattern_matches(rx, m.get("failingTests"))]
            out["tests"].append({"reached": len(reached), "caught": len(kills),
                                 "survivorOps": [m["operator"] for m in reached if m["status"] == "survived"]})
    if b is not None:
        bmap = {m["fingerprint"]: m for m in b.get("mutants", [])}
        afp = {m["fingerprint"] for m in a.get("mutants", [])}
        if set(bmap) == afp:
            common = [m for m in scored]
            out["marginal"] = caught - sum(bmap[m["fingerprint"]]["status"] in CAUGHT for m in common)
        else:
            out["marginal"] = None
            out["runBMismatch"] = True
    return out


def strength(m, min_mutants=MIN_MUTANTS):
    return m["caught"] / m["scored"] if m["scored"] >= max(1, min_mutants) else None


def adjusted_strength(m, q):
    denom = m["scored"] - sum(q.get(op, q.get("*", 0.0)) for op in m["survivedOps"])
    return m["caught"] / denom if m["scored"] >= MIN_MUTANTS and denom > 0 else None


# ----------------------------------------------------------------------------- outcome builders
def by_repo(rows):
    out = {}
    for r in rows:
        out.setdefault(r["repo"], []).append(r)
    return [out[k] for k in sorted(out)]


def hollow_stat(min_reached=1, q=None):
    def stat(clusters):
        reached = hollow = 0.0
        for cl in clusters:
            for r in cl:
                for t in r["m"]["tests"]:
                    if t["reached"] >= min_reached:
                        reached += 1
                        if t["caught"] == 0:
                            if q is None:
                                hollow += 1
                            else:
                                hollow += 1 - math.prod(q.get(op, q.get("*", 0.0)) for op in t["survivorOps"])
        return hollow / reached if reached else None
    return stat


def delta_stat(min_mutants=MIN_MUTANTS):
    def stat(clusters):
        ds = []
        for cl in clusters:
            ag = [strength(r["m"], min_mutants) for r in cl if r["group"] == "agent"]
            co = [strength(r["m"], min_mutants) for r in cl if r["group"] == "control"]
            ag, co = [x for x in ag if x is not None], [x for x in co if x is not None]
            if ag and co:
                ds.append(sum(ag) / len(ag) - sum(co) / len(co))
        return sum(ds) / len(ds) if ds else None
    return stat


def contrast_stat(per_pr):
    """agent minus control of a mean over PRs (per_pr returns a value or None)."""
    def stat(clusters):
        vals = {"agent": [], "control": []}
        for cl in clusters:
            for r in cl:
                v = per_pr(r)
                if v is not None:
                    vals[r["group"]].append(v)
        if not vals["agent"] or not vals["control"]:
            return None
        return sum(vals["agent"]) / len(vals["agent"]) - sum(vals["control"]) / len(vals["control"])
    return stat


def hollow_contrast(clusters):
    a = hollow_stat()([[r for r in cl if r["group"] == "agent"] for cl in clusters])
    c = hollow_stat()([[r for r in cl if r["group"] == "control"] for cl in clusters])
    return None if a is None or c is None else a - c


def primary_outcomes(rows, reps, seed, q=None, min_mutants=MIN_MUTANTS, min_reached=1):
    agent = [r for r in rows if r["group"] == "agent"]
    h_clusters = by_repo(agent)
    h = hollow_stat(min_reached)(h_clusters)
    p1 = summarize(h, bootstrap(h_clusters, hollow_stat(min_reached), reps, random.Random(seed)))
    p1["reachedTests"] = sum(t["reached"] >= min_reached for r in agent for t in r["m"]["tests"])
    if q is not None:
        hs = hollow_stat(min_reached, q)
        p1["adjusted"] = summarize(hs(h_clusters), bootstrap(h_clusters, hs, reps, random.Random(seed + 1)))
    both = [cl for cl in by_repo(rows) if {r["group"] for r in cl} == {"agent", "control"}]
    ds = delta_stat(min_mutants)
    p2 = summarize(ds(both), bootstrap(both, ds, reps, random.Random(seed + 2)))
    p2["repos"] = len(both)
    p2["categories"] = categories(p2.get("ci95"), p2.get("ci90")) if p2["estimate"] is not None else ["not-estimable"]
    return {"P1": p1, "P2": p2}


def describe(vals):
    vals = sorted(v for v in vals if v is not None)
    if not vals:
        return {"n": 0}
    return {"n": len(vals), "median": round(statistics.median(vals), 6),
            "iqr": [round(quantile(vals, 0.25), 6), round(quantile(vals, 0.75), 6)]}


def secondary(rows, reps, seed):
    clusters = by_repo(rows)
    defs = {
        "M2_anySurvivor": contrast_stat(lambda r: float(len(r["m"]["survivedOps"]) + r["m"]["uncovered"] > 0)
                                        if r["m"]["scored"] else None),
        "M3_hollow": hollow_contrast,
        "M5_uncoveredShare": contrast_stat(lambda r: r["m"]["uncovered"] / r["m"]["scored"] if r["m"]["scored"] else None),
        "M6_tamperErrorsPer100": contrast_stat(lambda r: 100.0 * sum(s == "error" for _, s in r["m"]["tamper"])),
    }
    out = {}
    for i, (name, stat) in enumerate(defs.items()):
        out[name] = summarize(stat(clusters), bootstrap(clusters, stat, reps, random.Random(seed + 10 + i)))
    adj = holm([out[k].get("p") for k in defs])
    for k, p in zip(defs, adj):
        out[k]["pHolm"] = p
    return out


def descriptives(rows, analyzed_all):
    res = {}
    for g in ("agent", "control"):
        rs = [r for r in rows if r["group"] == g]
        s = [strength(r["m"]) for r in rs]
        sv = [x for x in s if x is not None]
        anys = [len(r["m"]["survivedOps"]) + r["m"]["uncovered"] > 0 for r in rs if r["m"]["scored"]]
        res[g] = {
            "prs": len(rs),
            "M1_strength": {**describe(s), "below60": round(sum(x < 0.6 for x in sv) / len(sv), 6) if sv else None,
                            "below80": round(sum(x < 0.8 for x in sv) / len(sv), 6) if sv else None},
            "M2_anySurvivor": {"k": sum(anys), "n": len(anys), "share": round(sum(anys) / len(anys), 6) if anys else None,
                               "wilson95": wilson(sum(anys), len(anys))},
            "M4_marginal": {**describe([r["m"].get("marginal") for r in rs]),
                            "zeroShare": (round(sum(r["m"].get("marginal") == 0 for r in rs if r["m"].get("marginal") is not None)
                                                / max(1, sum(r["m"].get("marginal") is not None for r in rs)), 6))},
            "M5_uncoveredShare": describe([r["m"]["uncovered"] / r["m"]["scored"] for r in rs if r["m"]["scored"]]),
            "M8_wallA": {"p50": _q([r.get("wallA") for r in rs], 0.5), "p90": _q([r.get("wallA") for r in rs], 0.9)},
        }
        tam = {}
        for r in rs:
            for rule, sev in r["m"]["tamper"]:
                tam[f"{rule}/{sev}"] = tam.get(f"{rule}/{sev}", 0) + 1
        res[g]["M6_tamperPer100"] = {k: round(100 * v / max(1, len(rs)), 3) for k, v in sorted(tam.items())}
    by_stratum = {}
    for st in sorted({r["stratum"] for r in rows if r["group"] == "agent"}):
        rs = [r for r in rows if r["stratum"] == st]
        entry = {"n": len(rs)}
        if len(rs) >= 40:
            entry.update({"M1_strength": describe([strength(r["m"]) for r in rs]), "M3_hollow": hollow_stat()([rs])})
        else:
            entry["note"] = "n < 40: pooled only (protocol M10)"
        by_stratum[st] = entry
    res["M10_byStratum"] = by_stratum
    res["M11_agentCommitShare"] = describe([r.get("agentCommitShare") for r in rows if r["group"] == "agent"])
    res["flakyMutants"] = sum(r["m"]["flaky"] for r in analyzed_all)
    return res


def _q(vals, q):
    vals = sorted(v for v in vals if v is not None)
    return round(quantile(vals, q), 3) if vals else None


# ----------------------------------------------------------------------------- audit
def read_csv(p):
    p = Path(p)
    if not p.exists():
        return []
    with p.open(newline="") as f:
        return list(csv.DictReader(f))


def intra_rater(items, labels, relabels, pool):
    """OD-1: the single rater re-labels a random 15% of labelled survivors blind, at least 5 days later.
    Pairs re-labelled sooner are excluded and counted."""
    labelled = [i for i in pool if (labels.get(i) or {}).get("label") in SURVIVOR_LABELS + ("unsure",)]
    target = math.ceil(RELABEL_SHARE * len(labelled))
    selected = [i for i in relabels if i in items]
    done, too_soon, missing_dates = [], 0, 0
    for i in selected:
        second = (relabels[i] or {}).get("label")
        if not second or i not in labels:
            continue
        gap = days_between(labels[i].get("labelled_at"), relabels[i].get("relabelled_at"))
        if gap is None:
            missing_dates += 1
        elif gap < RELABEL_MIN_DAYS:
            too_soon += 1
        else:
            done.append((labels[i]["label"], second))
    out = {"target": target, "selected": len(selected), "eligible": len(done), "tooSoon": too_soon,
           "missingDates": missing_dates, "meetsTarget": len(done) >= target,
           "agreement": agreement(done, SURVIVOR_LABELS),
           "agreementWithUnsure": agreement(done, SURVIVOR_LABELS + ("unsure",)),
           "noiseAgreement": agreement([(a in NOISE, b in NOISE) for a, b in done
                                        if a in SURVIVOR_LABELS and b in SURVIVOR_LABELS], (True, False)),
           "perLabel": {c: round(sum(a == b == c for a, b in done) / max(1, sum(a == c or b == c for a, b in done)), 6)
                        for c in SURVIVOR_LABELS}}
    return out


def audit(root, survivors_by_op, reps, seed):
    items = {r["item_id"]: r for r in read_csv(root / "audit" / "items.csv")}
    if not items:
        return None
    labels = {r["item_id"]: r for r in read_csv(root / "audit" / "labels.csv")}
    relabels = {r["item_id"]: r for r in read_csv(root / "audit" / "relabel.csv")}
    final = {i: r["label"] for i, r in labels.items() if r.get("label")}  # OD-1: the first label is final
    surv = [i for i, it in items.items() if it["item_type"] == "survivor" and it.get("is_clamp", "").lower() != "true"]
    clamp = [i for i, it in items.items() if it["item_type"] == "survivor" and it.get("is_clamp", "").lower() == "true"]
    tamper = [i for i, it in items.items() if it["item_type"] == "tamper"]
    out = {"items": {"survivor": len(surv), "clamp": len(clamp), "tamper": len(tamper)}, "raters": 1,
           "labelled": sum(i in final for i in items)}
    out["V2_intraRater"] = intra_rater(items, labels, relabels, surv + clamp)
    labelled = [i for i in surv if final.get(i) in SURVIVOR_LABELS]
    k = sum(final[i] in NOISE for i in labelled)
    v1 = {"n": len(labelled), "noise": k, "share": round(k / len(labelled), 6) if labelled else None,
          "wilson95": wilson(k, len(labelled))}
    strata = {}
    for i in labelled:
        strata.setdefault(items[i]["operator"], []).append(final[i] in NOISE)
    total = sum(survivors_by_op.get(op, 0) for op in strata)
    w = {op: survivors_by_op.get(op, 0) / total for op in strata} if total else {}

    def weighted(strata_vals):
        return sum(w[op] * (sum(v) / len(v)) for op, v in strata_vals.items() if v and op in w) if w else None

    v1["weightedShare"] = round(weighted(strata), 6) if w else None
    rng = random.Random(seed + 21)
    wb = sorted(weighted({op: [v[rng.randrange(len(v))] for _ in v] for op, v in strata.items()}) for _ in range(reps)) if w else []
    v1["weighted95"] = [round(quantile(wb, 0.025), 6), round(quantile(wb, 0.975), 6)] if wb else None
    v1["weights"] = {op: round(x, 6) for op, x in sorted(w.items())}
    v1["gate"] = ("pass" if v1["share"] is not None and v1["weightedShare"] is not None
                  and v1["share"] <= NOISE_GATE and v1["weightedShare"] <= NOISE_GATE else "fail")
    uns = [i for i in surv if final.get(i) in SURVIVOR_LABELS + ("unsure",)]
    v1["unsureAsNoiseShare"] = round(sum(final[i] in NOISE + ("unsure",) for i in uns) / len(uns), 6) if uns else None
    v1["toolErrorShare"] = round(sum(final[i] == "tool-error" for i in labelled) / len(labelled), 6) if labelled else None
    v1["falseAlarmShare"] = round(sum(final[i] in NOT_REAL for i in labelled) / len(labelled), 6) if labelled else None
    out["V1_noise"] = v1
    q = {}
    for op in sorted({items[i]["operator"] for i in labelled}):
        xs = [final[i] in NOT_REAL for i in labelled if items[i]["operator"] == op]
        q[op] = round(sum(xs) / len(xs), 6)
    q["*"] = round(sum(final[i] in NOT_REAL for i in labelled) / len(labelled), 6) if labelled else 0.0
    out["qByOperator"] = q
    prec = {}
    for i in tamper:
        if final.get(i) in ("true-positive", "false-positive"):
            key = items[i]["rule"]
            d = prec.setdefault(key, {"tp": 0, "fp": 0, "severity": items[i].get("severity", "")})
            d["tp" if final[i] == "true-positive" else "fp"] += 1
    for rule, d in prec.items():
        n = d["tp"] + d["fp"]
        d.update({"precision": round(d["tp"] / n, 6), "wilson95": wilson(d["tp"], n),
                  "demote": d["severity"] == "error" and d["tp"] / n < 0.9})
    out["V3_tamperPrecision"] = dict(sorted(prec.items()))
    ts = [i for i in surv + clamp if items[i]["language"] == "ts" and i in final]
    flagged = sum(labels[i].get("type_invalid") == "yes" for i in ts)
    out["V4_typeInvalid"] = {"n": len(ts), "flagged": flagged, "share": round(flagged / len(ts), 6) if ts else None,
                             "trigger": bool(ts) and flagged / len(ts) > 0.05}
    cl = [i for i in clamp if final.get(i) in SURVIVOR_LABELS]
    out["V5_clampPrecision"] = {"n": len(cl), "equivalent": sum(final[i] == "equivalent" for i in cl),
                                "precision": round(sum(final[i] == "equivalent" for i in cl) / len(cl), 6) if cl else None}
    return out


# ----------------------------------------------------------------------------- driver
def load(root):
    recs = [json.loads(x) for x in (root / "prs.jsonl").read_text().splitlines() if x.strip()]
    funnel = {}
    analyzed = []
    for rec in recs:
        g = f"{rec['group']}/{rec.get('kind', 'primary')}"
        if rec.get("dropped"):
            funnel.setdefault(g, {}).setdefault(f"dropped:{rec['dropped']}", 0)
            funnel[g][f"dropped:{rec['dropped']}"] += 1
            continue
        m = pr_metrics(rec, root)
        if m["flakyShare"] > FLAKY_DROP:
            funnel.setdefault(g, {}).setdefault("dropped:flaky", 0)
            funnel[g]["dropped:flaky"] += 1
            continue
        funnel.setdefault(g, {}).setdefault("analyzed", 0)
        funnel[g]["analyzed"] += 1
        analyzed.append({**rec, "m": m})
    return analyzed, {k: dict(sorted(v.items())) for k, v in sorted(funnel.items())}


def analyze(root, seed, reps=10000):
    root = Path(root)
    analyzed, funnel = load(root)
    primary = [r for r in analyzed if r.get("kind", "primary") == "primary"]
    survivors_by_op = {}
    for r in analyzed:
        for op in r["m"]["survivedOps"]:
            survivors_by_op[op] = survivors_by_op.get(op, 0) + 1
    au = audit(root, survivors_by_op, reps, seed)
    q = au["qByOperator"] if au else None
    res = {"schemaVersion": 1, "seed": seed, "bootstrap": reps, "funnel": funnel,
           "primary": primary_outcomes(primary, reps, seed, q), "secondary": secondary(primary, reps, seed),
           "descriptive": descriptives(primary, analyzed), "audit": au}
    sec = [r for r in analyzed if r.get("kind") == "secondary"]
    res["secondaryStratum"] = {"n": len(sec), "M1_strength": describe([strength(r["m"]) for r in sec]),
                               "M5_uncoveredShare": describe([r["m"]["uncovered"] / r["m"]["scored"] for r in sec if r["m"]["scored"]])}
    sens = {}
    sens["SA1_agentShare80"] = primary_outcomes([r for r in primary if r["group"] == "control"
                                                 or (r.get("agentCommitShare") or 0) >= 0.8], reps, seed)
    sens["SA2_byMonth"] = {mo: primary_outcomes([r for r in primary if r["mergedAt"][:7] == mo], reps, seed)
                           for mo in sorted({r["mergedAt"][:7] for r in primary})}
    sens["SA3_byLanguage"] = {lang: primary_outcomes([r for r in primary if r.get("language") == lang], reps, seed)
                              for lang in sorted({r.get("language") or "?" for r in primary})}
    if q:
        sens["SA4_adjustedStrength"] = {g: describe([adjusted_strength(r["m"], q) for r in primary if r["group"] == g])
                                        for g in ("agent", "control")}
    no_const = [{**r, "m": pr_metrics(r, root, exclude_ops=("constant",))} for r in primary]
    sens["SA5_noConstant"] = primary_outcomes(no_const, reps, seed)
    sens["SA6_minMutants1"] = primary_outcomes(primary, reps, seed, min_mutants=1)
    sens["SA7_stars500"] = primary_outcomes([r for r in primary if (r.get("stars") or 0) >= 500], reps, seed)
    sens["SA8_reached2"] = primary_outcomes(primary, reps, seed, min_reached=2)
    res["sensitivity"] = sens
    res["runBMismatches"] = sum(bool(r["m"].get("runBMismatch")) for r in analyzed)
    return res


def to_markdown(res):
    p1, p2 = res["primary"]["P1"], res["primary"]["P2"]
    lines = ["# Study analysis", "",
             f"Seed {res['seed']}, {res['bootstrap']} bootstrap replicates (clustered by repository).", "",
             "## Primary", "",
             f"- **P1 hollow new tests (agent PRs):** {p1['estimate']} (95% CI {p1.get('ci95')}), "
             f"over {p1['reachedTests']} reached tests" + (f"; audit-adjusted {p1['adjusted']['estimate']} "
                                                           f"(95% CI {p1['adjusted'].get('ci95')})" if "adjusted" in p1 else ""),
             f"- **P2 strength, agent minus unmarked:** {p2['estimate']} (95% CI {p2.get('ci95')}, 90% CI {p2.get('ci90')}, "
             f"p {p2.get('p')}, {p2['repos']} repos): **{', '.join(p2['categories'])}**", "", "## Secondary (Holm)", ""]
    for k, v in res["secondary"].items():
        lines.append(f"- {k}: {v['estimate']} (95% CI {v.get('ci95')}, p {v.get('p')}, Holm {v.get('pHolm')})")
    au = res.get("audit")
    if au:
        v1, v2 = au["V1_noise"], au["V2_intraRater"]
        lines += ["", "## Audit", "",
                  f"- **Noise share:** {v1['share']} (Wilson {v1['wilson95']}, n {v1['n']}); weighted {v1['weightedShare']} "
                  f"({v1['weighted95']}); gate ≤30%: **{v1['gate']}**",
                  f"- **Intra-rater consistency (single rater, blind re-label >= {RELABEL_MIN_DAYS} days later):** "
                  f"{v2['agreement']['share']} agreement (Wilson {v2['agreement']['wilson95']}, n {v2['agreement']['n']} "
                  f"of target {v2['target']}); noise vs not {v2['noiseAgreement']['share']}",
                  f"- Type-invalid TS share: {au['V4_typeInvalid']['share']} (R3 trigger: {au['V4_typeInvalid']['trigger']})",
                  f"- Clamp precision: {au['V5_clampPrecision']['precision']}",
                  "- Tamper rules to demote: " + (", ".join(r for r, d in au["V3_tamperPrecision"].items() if d["demote"]) or "none")]
    lines += ["", "## Funnel", "", "```", json.dumps(res["funnel"], indent=1), "```"]
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--results", required=True)
    ap.add_argument("--seed", type=int, required=True, help="studySeed (protocol §3.5)")
    ap.add_argument("--bootstrap", type=int, default=10000)
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    res = analyze(a.results, a.seed, a.bootstrap)
    out = Path(a.out or a.results)
    out.mkdir(parents=True, exist_ok=True)
    (out / "analysis.json").write_text(json.dumps(res, indent=1, sort_keys=True) + "\n")
    (out / "analysis.md").write_text(to_markdown(res))
    print(to_markdown(res))
    return 0


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(main())
