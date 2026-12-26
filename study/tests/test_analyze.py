"""Tests for study/analysis/analyze.py on synthetic data with known answers."""
import csv
import json
import random
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analysis"))
import analyze as A  # noqa: E402

REPS = 300


class Statistics(unittest.TestCase):
    def test_wilson_known_values(self):
        self.assertEqual(A.wilson(0, 10)[0], 0.0)
        self.assertAlmostEqual(A.wilson(0, 10)[1], 0.277533, places=5)
        lo, hi = A.wilson(5, 10)
        self.assertAlmostEqual(lo, 0.236593, places=5)
        self.assertAlmostEqual(hi, 0.763407, places=5)
        self.assertIsNone(A.wilson(0, 0))

    def test_agreement_with_wilson(self):
        pairs = [("real-gap", "real-gap")] * 17 + [("real-gap", "noise")] * 3 + [("unsure", "real-gap")]
        got = A.agreement(pairs, A.SURVIVOR_LABELS)
        self.assertEqual((got["n"], got["agree"], got["share"]), (20, 17, 0.85))
        self.assertEqual(got["wilson95"], A.wilson(17, 20))
        self.assertEqual(A.agreement([], A.SURVIVOR_LABELS)["share"], None)

    def test_days_between(self):
        self.assertEqual(A.days_between("2027-01-03T10:00Z", "2027-01-08T10:00Z"), 5.0)
        self.assertLess(A.days_between("2027-01-03T10:00Z", "2027-01-08T09:59Z"), 5)
        self.assertIsNone(A.days_between("", "2027-01-08T10:00Z"))

    def test_holm(self):
        self.assertEqual(A.holm([0.01, 0.04, 0.03, 0.005]), [0.03, 0.06, 0.06, 0.02])
        self.assertEqual(A.holm([None, 0.5]), [None, 0.5])

    def test_categories(self):
        self.assertEqual(A.categories([-0.2, -0.1], [-0.19, -0.11]), ["lower"])
        self.assertEqual(A.categories([0.01, 0.2], [0.02, 0.19]), ["higher"])
        self.assertEqual(A.categories([-0.03, 0.04], [-0.02, 0.03]), ["equivalent"])
        self.assertEqual(A.categories([-0.04, -0.01], [-0.035, -0.015]), ["lower", "equivalent"])
        self.assertEqual(A.categories([-0.2, 0.1], [-0.18, 0.08]), ["inconclusive"])

    def test_bootstrap_is_seeded_and_percentiles_interpolate(self):
        cl = [[x] for x in range(10)]
        mean = lambda s: sum(x[0] for x in s) / len(s)  # noqa: E731
        self.assertEqual(A.bootstrap(cl, mean, 50, random.Random(3)), A.bootstrap(cl, mean, 50, random.Random(3)))
        self.assertEqual(A.quantile([0, 10], 0.25), 2.5)


# ----------------------------------------------------------------------------- synthetic study
def mutant(fp, op, status, covering=(), failing=()):
    return {"fingerprint": fp, "operator": op, "status": status, "coveringTests": list(covering),
            "failingTests": list(failing)}


def report(mutants, tamper=(), changed=()):
    return {"schemaVersion": 1, "run": {"noBail": True, "changedTests": list(changed)}, "mutants": list(mutants),
            "tamper": list(tamper), "summary": {}}


def strength_report(prefix, caught, scored, op="boundary"):
    return [mutant(f"{prefix}{i}", op, "killed" if i < caught else "survived", ["t::a"]) for i in range(scored)]


class Study:
    def __init__(self):
        self.root = Path(tempfile.mkdtemp())
        self.recs = []

    def add(self, key, repo, group, a, n=None, b=None, **kw):
        d = self.root / "reports" / key.replace("/", "_").replace("#", "_")
        d.mkdir(parents=True, exist_ok=True)
        rec = {"key": key, "repo": repo, "group": group, "stratum": kw.pop("stratum", "claude" if group == "agent" else "control"),
               "kind": kw.pop("kind", "primary"), "mergedAt": kw.pop("mergedAt", "2026-09-01T00:00:00Z"),
               "stars": kw.pop("stars", 1000), "language": kw.pop("language", "TypeScript"), "dropped": None,
               "wallA": kw.pop("wallA", 60.0), **kw}
        for name, rep in (("a", a), ("n", n if n is not None else a), ("b", b)):
            if rep is not None:
                (d / f"{name}.json").write_text(json.dumps(rep))
                rec[name] = str((d / f"{name}.json").relative_to(self.root))
        self.recs.append(rec)

    def drop(self, key, group, reason):
        self.recs.append({"key": key, "repo": "x/y", "group": group, "kind": "primary", "dropped": reason})

    def write(self):
        (self.root / "prs.jsonl").write_text("".join(json.dumps(r) + "\n" for r in self.recs))
        return self.root


def strength_study(agent_caught, control_caught, repos=8):
    s = Study()
    for i in range(repos):
        for j in range(2):
            s.add(f"o/r{i}#{j}", f"o/r{i}", "agent", report(strength_report("a", agent_caught, 10)))
        s.add(f"o/r{i}#9", f"o/r{i}", "control", report(strength_report("c", control_caught, 10)))
    return s


class PrimaryOutcomes(unittest.TestCase):
    def test_constant_gap_is_lower(self):
        res = A.analyze(strength_study(6, 8).write(), 7, REPS)
        p2 = res["primary"]["P2"]
        self.assertAlmostEqual(p2["estimate"], -0.2)
        self.assertEqual(p2["ci95"], [-0.2, -0.2])
        self.assertEqual(p2["categories"], ["lower"])
        self.assertEqual(p2["repos"], 8)
        self.assertEqual(res["descriptive"]["agent"]["M1_strength"]["median"], 0.6)
        self.assertEqual(res["descriptive"]["agent"]["M1_strength"]["below80"], 1.0)

    def test_no_gap_is_equivalent(self):
        res = A.analyze(strength_study(7, 7).write(), 7, REPS)
        self.assertEqual(res["primary"]["P2"]["categories"], ["equivalent"])

    def test_varying_gap_mean_of_repo_differences(self):
        s = Study()
        gaps = {0: (6, 8), 1: (8, 8), 2: (5, 9)}  # d_r = -0.2, 0, -0.4 -> mean -0.2
        for i, (ag, co) in gaps.items():
            s.add(f"o/r{i}#1", f"o/r{i}", "agent", report(strength_report("a", ag, 10)))
            s.add(f"o/r{i}#2", f"o/r{i}", "control", report(strength_report("c", co, 10)))
        s.add("o/solo#1", "o/solo", "agent", report(strength_report("a", 0, 10)))  # no control: not in Delta
        p2 = A.analyze(s.write(), 1, REPS)["primary"]["P2"]
        self.assertAlmostEqual(p2["estimate"], -0.2)
        self.assertEqual(p2["repos"], 3)
        self.assertLessEqual(p2["ci95"][0], -0.2)
        self.assertGreaterEqual(p2["ci95"][1], -0.2)

    def test_hollow_tests_and_min_mutants(self):
        s = Study()
        changed = [{"id": "t.test.ts::adds", "pattern": r"^t\.test\.ts::adds$"},
                   {"id": "t.test.ts::param", "pattern": r"^t\.test\.ts::param\[.*\]$"},
                   {"id": "t.test.ts::unreached", "pattern": r"^t\.test\.ts::unreached$"}]
        muts = [mutant("m1", "boundary", "survived", ["t.test.ts::adds"]),
                mutant("m2", "delete", "survived", ["t.test.ts::adds", "t.test.ts::param[1]"]),
                mutant("m3", "equality", "killed", ["t.test.ts::param[2]"], ["t.test.ts::param[2]"]),
                mutant("m4", "boundary", "killed", ["t.test.ts::other"], ["t.test.ts::other"]),
                mutant("m5", "return", "uncovered")]
        s.add("o/r#1", "o/r", "agent", report(muts, changed=changed))
        res = A.analyze(s.write(), 1, REPS)
        p1 = res["primary"]["P1"]
        self.assertEqual(p1["reachedTests"], 2)  # unreached test excluded
        self.assertEqual(p1["estimate"], 0.5)  # "adds" hollow, "param" caught m3
        m = A.pr_metrics(s.recs[0], s.root)
        self.assertEqual((m["scored"], m["caught"], m["uncovered"]), (5, 2, 1))
        self.assertIsNotNone(A.strength(m))
        self.assertIsNone(A.strength({**m, "scored": 4}))

    def test_flaky_mutants_are_excluded_and_flaky_prs_dropped(self):
        s = Study()
        a = strength_report("m", 5, 10)
        n = json.loads(json.dumps(a))
        n[0]["status"] = "survived"  # killed in A, survived in N: flaky
        s.add("o/r#1", "o/r", "agent", report(a), n=report(n))
        m = A.pr_metrics(s.recs[0], s.write())
        self.assertEqual((m["flaky"], m["scored"], m["caught"]), (1, 9, 4))
        s2 = Study()
        n2 = json.loads(json.dumps(a))
        for x in n2[:3]:
            x["status"] = "survived"
        s2.add("o/r#1", "o/r", "agent", report(a), n=report(n2))
        s2.drop("o/q#2", "control", "install")
        res = A.analyze(s2.write(), 1, 50)
        self.assertEqual(res["funnel"], {"agent/primary": {"dropped:flaky": 1}, "control/primary": {"dropped:install": 1}})

    def test_marginal_kills_and_run_b_mismatch(self):
        s = Study()
        a = strength_report("m", 6, 10)
        b = json.loads(json.dumps(a))
        for x in b[:4]:
            x["status"] = "survived"  # pre-existing tests catch only 2 of the 6
        s.add("o/r#1", "o/r", "agent", report(a), b=report(b))
        s.add("o/r#2", "o/r", "agent", report(a), b=report(b[:-1]))  # B mutated a different set
        root = s.write()
        self.assertEqual(A.pr_metrics(s.recs[0], root)["marginal"], 4)
        self.assertTrue(A.pr_metrics(s.recs[1], root)["runBMismatch"])
        self.assertEqual(A.analyze(root, 1, 50)["runBMismatches"], 1)


# ----------------------------------------------------------------------------- audit
def write_csv(path, header, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=header)
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k, "") for k in header})


ITEM_COLS = ["item_id", "item_type", "pr_key", "group", "operator", "language", "fingerprint", "rule", "severity", "is_clamp"]
RATER_COLS = ["item_id", "item_type", "language", "operator", "rater_id", "label", "type_invalid", "confidence",
              "rationale", "minutes", "labelled_at", "notes"]
RELABEL_COLS = ["item_id", "item_type", "language", "operator", "label", "type_invalid", "confidence", "rationale",
                "minutes", "relabelled_at", "notes"]


class Audit(unittest.TestCase):
    def build(self, relabel=None):
        """Survivor population 80 boundary / 20 delete. Audit: boundary 10 items (2 noise), delete 10 (5 equivalent).
        Unweighted noise 7/20 = 0.35; weighted 0.8*0.2 + 0.2*0.5 = 0.26 -> gate fails (both must be <= 0.30).
        One rater (OD-1); the re-label sheet holds 4 items: 3 re-labelled 6 days later (2 agree), 1 after 2 days."""
        s = Study()
        muts = [mutant(f"b{i}", "boundary", "survived", ["t::x"]) for i in range(80)]
        muts += [mutant(f"d{i}", "delete", "survived", ["t::x"]) for i in range(20)]
        s.add("o/r#1", "o/r", "agent", report(muts, tamper=[{"rule": "T01", "severity": "error"}]))
        root = s.write()
        items, labels = [], []
        day = "2027-01-03T10:00Z"
        for i in range(10):
            items.append({"item_id": f"S{i:03d}", "item_type": "survivor", "operator": "boundary", "language": "ts"})
            labels.append({"item_id": f"S{i:03d}", "label": "noise" if i < 2 else "real-gap",
                           "type_invalid": "yes" if i == 0 else "no", "labelled_at": day})
        for i in range(10, 20):
            items.append({"item_id": f"S{i:03d}", "item_type": "survivor", "operator": "delete", "language": "py"})
            labels.append({"item_id": f"S{i:03d}", "label": "equivalent" if i < 15 else "real-gap", "labelled_at": day})
        items.append({"item_id": "C000", "item_type": "survivor", "operator": "boundary", "language": "ts", "is_clamp": "true"})
        labels.append({"item_id": "C000", "label": "equivalent", "labelled_at": day})
        for i in range(10):
            items.append({"item_id": f"T{i:03d}", "item_type": "tamper", "rule": "T01", "severity": "error"})
            labels.append({"item_id": f"T{i:03d}", "label": "true-positive" if i < 8 else "false-positive", "labelled_at": day})
        later, soon = "2027-01-09T10:00Z", "2027-01-05T10:00Z"
        relabel = relabel if relabel is not None else [
            {"item_id": "S000", "label": "noise", "relabelled_at": later},
            {"item_id": "S012", "label": "equivalent", "relabelled_at": later},
            {"item_id": "S015", "label": "noise", "relabelled_at": later},  # was real-gap: a disagreement
            {"item_id": "S016", "label": "real-gap", "relabelled_at": soon}]  # only 2 days: excluded
        write_csv(root / "audit/items.csv", ITEM_COLS, items)
        write_csv(root / "audit/labels.csv", RATER_COLS, labels)
        write_csv(root / "audit/relabel.csv", RELABEL_COLS, relabel)
        return root

    def test_noise_share_weighting_and_gate(self):
        au = A.analyze(self.build(), 5, 200)["audit"]
        v1 = au["V1_noise"]
        self.assertEqual((v1["n"], v1["noise"], v1["share"]), (20, 7, 0.35))
        self.assertEqual(v1["weights"], {"boundary": 0.8, "delete": 0.2})
        self.assertAlmostEqual(v1["weightedShare"], 0.26)
        self.assertEqual(v1["gate"], "fail")
        self.assertEqual(v1["wilson95"], A.wilson(7, 20))
        self.assertEqual(au["raters"], 1)

    def test_intra_rater_consistency(self):
        v2 = A.analyze(self.build(), 5, 200)["audit"]["V2_intraRater"]
        self.assertEqual(v2["target"], 4)  # ceil(15% of 21 labelled survivor-scheme items)
        self.assertEqual((v2["selected"], v2["eligible"], v2["tooSoon"]), (4, 3, 1))
        self.assertFalse(v2["meetsTarget"])
        self.assertEqual((v2["agreement"]["agree"], v2["agreement"]["n"]), (2, 3))
        self.assertEqual(v2["agreement"]["wilson95"], A.wilson(2, 3))
        self.assertEqual(v2["noiseAgreement"]["share"], round(2 / 3, 6))  # S015 flips real-gap -> noise
        self.assertNotIn("V2_kappa", A.analyze(self.build(), 5, 50)["audit"])

    def test_precision_type_invalid_clamp(self):
        au = A.analyze(self.build(), 5, 200)["audit"]
        t01 = au["V3_tamperPrecision"]["T01"]
        self.assertEqual((t01["tp"], t01["fp"], t01["precision"], t01["demote"]), (8, 2, 0.8, True))
        self.assertEqual(au["V4_typeInvalid"]["flagged"], 1)
        self.assertEqual(au["V4_typeInvalid"]["n"], 11)
        self.assertTrue(au["V4_typeInvalid"]["trigger"])  # 1/11 > 5%
        self.assertEqual(au["V5_clampPrecision"]["precision"], 1.0)
        self.assertEqual(au["qByOperator"]["delete"], 0.5)
        self.assertEqual(au["qByOperator"]["boundary"], 0.2)

    def test_relabel_draw(self):
        import relabel as R
        root = self.build(relabel=[])
        (root / "audit/relabel.csv").unlink()
        items = R.read(root / "audit/items.csv")
        labels = R.read(root / "audit/labels.csv")
        labels[0]["labelled_at"] = "2027-01-08T10:00Z"  # too recent on the session day: not eligible
        rows, stats = R.draw(items, labels, 99, "2027-01-10T09:00")
        self.assertEqual(stats, {"labelled": 21, "target": 4, "eligible": 20, "picked": 4})
        self.assertNotIn("S000", [r["item_id"] for r in rows])
        self.assertTrue(all(r["item_type"] == "survivor" for r in rows))
        self.assertEqual(rows, R.draw(items, labels, 99, "2027-01-10T09:00")[0])  # deterministic
        self.assertNotEqual(rows, R.draw(items, labels, 100, "2027-01-10T09:00")[0])
        import contextlib
        import io
        with contextlib.redirect_stdout(io.StringIO()):
            R.main(["--audit", str(root / "audit"), "--seed", "99", "--at", "2027-01-10T09:00"])
        sheet = (root / "audit/relabel.csv").read_text().splitlines()
        self.assertEqual(sheet[0].split(","), R.COLUMNS)
        self.assertEqual(len(sheet), 5)
        self.assertTrue(all(line.split(",")[4] == "" for line in sheet[1:]))  # blind: no label shown
        with self.assertRaises(SystemExit):
            R.main(["--audit", str(root / "audit"), "--seed", "99", "--at", "2027-01-10T09:00"])

    def test_adjusted_hollow_uses_q(self):
        # one hollow test reaching one delete survivor (q 0.5) -> adjusted H* = 0.5
        root = self.build()
        rec = json.loads((root / "prs.jsonl").read_text().splitlines()[0])
        rep = {"run": {"changedTests": [{"id": "t::x", "pattern": "^t::x$"}]},
               "mutants": [mutant("d0", "delete", "survived", ["t::x"])] * 5, "tamper": []}
        (root / rec["a"]).write_text(json.dumps(rep))
        (root / rec["n"]).write_text(json.dumps(rep))
        p1 = A.analyze(root, 5, 100)["primary"]["P1"]
        self.assertEqual(p1["estimate"], 1.0)
        self.assertEqual(p1["adjusted"]["estimate"], 0.5)


class Cli(unittest.TestCase):
    def test_deterministic_outputs(self):
        root = strength_study(6, 8, repos=4).write()
        outs = []
        for d in ("o1", "o2"):
            import contextlib
            import io
            with contextlib.redirect_stdout(io.StringIO()):
                A.main(["--results", str(root), "--seed", "11", "--bootstrap", "100", "--out", str(root / d)])
            outs.append((root / d / "analysis.json").read_text())
        self.assertEqual(outs[0], outs[1])
        self.assertIn("**lower**", (root / "o1" / "analysis.md").read_text())


class TimingHarness(unittest.TestCase):
    def test_synthetic_study_runs_end_to_end_at_small_size(self):
        import timing_check
        root = Path(tempfile.mkdtemp())
        n = timing_check.build(root, 40)
        self.assertGreater(n, 30)
        res = A.analyze(root, 1, 50)
        self.assertEqual(len(res["sensitivity"]), 8)
        self.assertEqual(res["audit"]["items"]["tamper"], 70)
        self.assertLessEqual(res["audit"]["items"]["survivor"] + res["audit"]["items"]["clamp"], 230)
        self.assertIsNotNone(res["audit"]["V2_intraRater"]["agreement"]["share"])
        self.assertIsNotNone(res["primary"]["P2"]["estimate"])


if __name__ == "__main__":
    unittest.main()
