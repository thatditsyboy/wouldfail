"""Tests for bench/ci/bt_report.py and the wouldfail wiring in the corpus harness.

  python3 -I -m unittest discover -s bench/ci/tests -v
Needs the built fixture repos (`python3 -I bench/corpus/build.py`); setUpModule builds them if absent.
"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

import bt_report  # noqa: E402
import synth  # noqa: E402

CORPUS = HERE.parents[1] / "corpus"
REF = bt_report.REFERENCE_MACHINE


def setUpModule():
    if not (CORPUS / "build" / "fx-vitest-ts").is_dir():
        subprocess.run([sys.executable, "-I", str(CORPUS / "build.py")], check=True, stdout=subprocess.DEVNULL)


def perfect_corpus(root, runs=("r1", "r2", "r3")):
    for fx in bt_report.ALL_FX:
        for br in ("agent-pr", "clean-pr"):
            for rid in runs:
                synth.write_run(root, fx, br, rid)


def rows(rep):
    return {r["id"]: r for r in rep["rows"]}


class PerfectRun(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        perfect_corpus(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def test_engine_rows_pass_at_phase_5(self):
        r = rows(bt_report.build_report(self.root, 5, REF, "gate"))
        for bt in ("BT-1", "BT-2", "BT-3", "BT-4", "BT-5", "BT-6", "BT-8", "BT-9"):
            self.assertEqual(r[bt]["status"], "pass", (bt, r[bt]["detail"]))
        self.assertEqual(r["BT-1"]["measured"]["total"], 58)
        self.assertEqual(r["BT-5"]["measured"]["total"], "30/30")

    def test_unmeasured_due_rows_block_in_gate_mode(self):
        rep = bt_report.build_report(self.root, 5, REF, "gate")
        r = rows(rep)
        self.assertEqual(r["BT-7"]["status"], "missing")
        self.assertTrue(r["BT-7"]["blocking"])
        self.assertEqual(r["BT-12"]["status"], "not-due")
        self.assertIn("BT-7", rep["summary"]["blocking"])

    def test_informational_mode_never_blocks(self):
        rep = bt_report.build_report(self.root, 5, REF, "informational")
        self.assertEqual(rep["summary"]["blocking"], [])

    def test_timing_rows_are_recorded_off_the_reference_machine(self):
        r = rows(bt_report.build_report(self.root, 5, "ci-4vcpu", "gate"))
        self.assertEqual(r["BT-8"]["status"], "recorded")
        self.assertFalse(r["BT-8"]["blocking"])
        self.assertEqual(r["BT-1"]["status"], "pass")

    def test_rows_before_their_gate_are_info(self):
        r = rows(bt_report.build_report(self.root, 3, REF, "gate"))
        self.assertEqual(r["BT-5"]["status"], "info")
        self.assertFalse(r["BT-5"]["blocking"])
        self.assertEqual(r["BT-9"]["status"], "info")

    def test_throughput_is_tracked(self):
        r = rows(bt_report.build_report(self.root, 5, REF, "gate"))
        self.assertEqual(r["BT-18"]["status"], "tracked")
        self.assertFalse(r["BT-18"]["blocking"])


class Failures(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        perfect_corpus(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def rewrite(self, fx, br, rid, change):
        rep = synth.report(fx, br)
        change(rep)
        synth.write_run(self.root, fx, br, rid, rep)

    def test_one_missed_weak_line_fails_bt1_in_one_run(self):
        def kill_first_weak(rep):
            next(m for m in rep["mutants"] if m["status"] == "survived")["status"] = "killed"
        self.rewrite("fx-vitest-ts", "agent-pr", "r2", kill_first_weak)
        r = rows(bt_report.build_report(self.root, 3, REF, "gate"))
        self.assertEqual(r["BT-1"]["status"], "fail")
        self.assertTrue(r["BT-1"]["blocking"])
        self.assertEqual(r["BT-1"]["measured"]["minPerFixture"]["fx-vitest-ts"], "21/22")

    def test_false_flag_on_a_clean_strong_line_fails_bt2(self):
        def survive_strong(rep):
            next(m for m in rep["mutants"] if m["status"] == "killed")["status"] = "survived"
        self.rewrite("fx-jest-js", "clean-pr", "r1", survive_strong)
        r = rows(bt_report.build_report(self.root, 3, REF, "gate"))
        self.assertEqual(r["BT-2"]["status"], "fail")

    def test_plain_survivor_on_equiv_lines_counts_against_bt3(self):
        def unhedge(rep):
            for m in rep["mutants"]:
                if m["status"] == "equivalent":
                    m["status"], m["statusReason"] = "survived", None
        self.rewrite("fx-jest-js", "agent-pr", "r1", unhedge)
        r = rows(bt_report.build_report(self.root, 3, REF, "gate"))
        self.assertEqual(r["BT-3"]["measured"]["hedged"], "1/3")
        self.assertEqual(r["BT-3"]["status"], "fail")

    def test_tamper_false_positive_on_negative_control_fails_bt5(self):
        neg = synth.GT["fixtures"]["fx-pytest-py"]["branches"]["clean-pr"]["negative_control_files"][0]

        def add_fp(rep):
            rep["tamper"].append({"rule": "T10", "severity": "error", "file": neg, "line": 1})
        self.rewrite("fx-pytest-py", "clean-pr", "r1", add_fp)
        r = rows(bt_report.build_report(self.root, 5, REF, "gate"))
        self.assertEqual(r["BT-5"]["status"], "fail")
        self.assertEqual(r["BT-5"]["measured"]["falsePositives"], 1)

    def test_warn_on_clean_pr_fails_bt6_at_phase_5(self):
        def warn(rep):
            rep["summary"]["verdict"] = "warn"
        self.rewrite("fx-vitest-ts", "clean-pr", "r3", warn)
        r = rows(bt_report.build_report(self.root, 5, REF, "gate"))
        self.assertEqual(r["BT-6"]["status"], "fail")

    def test_slow_median_fails_bt8(self):
        for rid in ("r1", "r2"):
            synth.write_run(self.root, "fx-vitest-ts", "agent-pr", rid, wall=12.5)
        r = rows(bt_report.build_report(self.root, 3, REF, "gate"))
        self.assertEqual(r["BT-8"]["status"], "fail")
        self.assertEqual(r["BT-8"]["measured"]["medianWallS"]["fx-vitest-ts"], 12.5)

    def test_regression_against_the_previous_gate(self):
        prev = bt_report.build_report(self.root, 3, REF, "gate")

        def kill_all_weak(rep):
            for m in rep["mutants"]:
                if m["status"] == "survived":
                    m["status"] = "killed"
        self.rewrite("fx-jest-js", "agent-pr", "r1", kill_all_weak)
        r = rows(bt_report.build_report(self.root, 3, REF, "gate", previous=prev))
        self.assertTrue(r["BT-1"]["regression"])
        self.assertEqual(r["BT-1"]["previousStatus"], "pass")


class OtherRows(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        perfect_corpus(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def test_bt7_variants(self):
        for variant, code in bt_report.VARIANTS.items():
            for mode in ("gate", "observe"):
                rep = synth.report("fx-vitest-ts", "agent-pr")
                rep["summary"].update({"verdict": "error", "exitCode": 3, "error": {"code": code}})
                base = synth.write_run(self.root, "fx-vitest-ts", "agent-pr", mode, rep, sub=f"variants/{variant}/wouldfail")
                Path(str(base) + ".err").write_text(f"wouldfail: error {code}: something\n  fix: do this\n  docs: url\n")
        r = rows(bt_report.build_report(str(self.root), 3, REF, "gate"))
        self.assertEqual(r["BT-7"]["status"], "pass", r["BT-7"]["detail"])

    def test_bt14_signals(self):
        for fx in bt_report.TSJS:
            synth.write_run(self.root, fx, "agent-pr", "int1", sub="signals/wouldfail", signal="INT", rc=130,
                            signal_exit_s=0.4)
            synth.write_run(self.root, fx, "agent-pr", "kill1", sub="signals/wouldfail", signal="KILL", rc=137,
                            signal_exit_s=0.1, tmpdir_leftovers=["tmp/wouldfail-x"] if fx == "fx-jest-js" else [])
        r = rows(bt_report.build_report(str(self.root), 3, REF, "gate"))
        self.assertEqual(r["BT-14"]["status"], "fail")
        self.assertIn("fx-jest-js/kill1: tmpdir_leftovers=1", r["BT-14"]["detail"])

    def test_bt15_dry_run_scope(self):
        for fx in bt_report.ALL_FX:
            synth.write_run(self.root, fx, "agent-pr", "d1", sub="dry/wouldfail-dry")
        r = rows(bt_report.build_report(str(self.root), 2, REF, "gate"))
        self.assertEqual(r["BT-15"]["status"], "pass", r["BT-15"]["detail"])
        rep = synth.report("fx-vitest-ts", "agent-pr")
        rep["mutants"][0].update({"file": "vitest.config.ts", "line": 1, "anchor": {"line": 1, "endLine": 1}})
        synth.write_run(self.root, "fx-vitest-ts", "agent-pr", "d1", rep, sub="dry/wouldfail-dry")
        r = rows(bt_report.build_report(str(self.root), 2, REF, "gate"))
        self.assertEqual(r["BT-15"]["status"], "fail")

    def test_markdown_and_cli(self):
        out = self.root / "bt-report.md"
        with contextlib.redirect_stdout(io.StringIO()):
            code = bt_report.main(["--results", str(self.root), "--phase", "3", "--machine", REF, "--mode", "gate"])
            again = bt_report.main(["--results", str(self.root), "--phase", "3", "--machine", REF])
        self.assertEqual(code, 1)  # BT-7, BT-14, BT-15 are due at phase 3 and missing
        self.assertIn("| BT-1 Weak-line recall |", out.read_text())
        rep = json.loads((self.root / "bt-report.json").read_text())
        self.assertIsNone(rep["generatedAt"])
        self.assertEqual(again, 0)


@unittest.skipUnless(os.environ.get("BENCH_WIRING_TEST", "1") == "1", "wiring test disabled")
class HarnessWiring(unittest.TestCase):
    """run_tool.sh with a fake wouldfail CLI that prints the synthetic report for its fixture."""

    def test_run_tool_and_parser(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake = Path(tmp) / "fake-wouldfail.cjs"
            fake.write_text(
                "const { execFileSync } = require('node:child_process');\n"
                "const git = (a) => execFileSync('git', a, { encoding: 'utf8' }).trim();\n"
                "const fx = git(['config', '--get', 'remote.origin.url']).split('/').pop();\n"
                "const br = git(['rev-parse', '--abbrev-ref', 'HEAD']);\n"
                f"process.stdout.write(execFileSync('python3', ['-I', {json.dumps(str(HERE / 'synth.py'))}, fx, br]));\n"
                "process.exitCode = br === 'agent-pr' ? 1 : 0;\n")
            env = {**os.environ, "WOULDFAIL_BIN": str(fake), "BENCH_RESULTS": f"{tmp}/corpus",
                   "BENCH_ROOT": tmp, "BENCH_DEPS": f"{tmp}/deps"}
            for br in ("agent-pr", "clean-pr"):
                subprocess.run(["bash", str(CORPUS / "harness" / "run_tool.sh"), "wouldfail", "fx-vitest-ts", br, "r1"],
                               env=env, check=True, capture_output=True)
            meta = json.loads((Path(tmp) / "corpus/wouldfail/fx-vitest-ts.agent-pr.r1.meta.json").read_text())
            self.assertEqual(meta["rc"], 1)
            self.assertEqual(meta["new_files_in_repo"], [])
            d = bt_report.Data(tmp, bt_report.load_score_module())
            run = d.scored("fx-vitest-ts", "agent-pr")[0]
            self.assertEqual(bt_report.weak_recall(run), (22, 22))
            self.assertEqual(run["score"]["tamper"]["recalled"], 11)
            self.assertEqual(d.scored("fx-vitest-ts", "clean-pr")[0]["score"]["verdict"], "pass")


class Bt16Anchor(unittest.TestCase):
    """BT-16 on the real fx-pytest-py case: a break on line 5 of an expression (lines 3-5) whose
    line 4 changed is on the diff by its anchor; anything the anchor does not cover still fails."""

    M7 = {"id": "m7", "file": "pkg/eligibility.py", "line": 5, "anchor": {"line": 3, "endLine": 5}}
    CH = {"pkg/eligibility.py": {4}}
    ROW = 'SURVIVED m7 pkg/eligibility.py:5 can_ship | and country != "XX"  ->  or country != "XX"'

    def test_row_ref_reads_id_file_and_line(self):
        self.assertEqual(bt_report.ROW_REF.findall(self.ROW), [("m7", "pkg/eligibility.py", "5")])

    def test_anchor_on_the_diff_passes(self):
        self.assertTrue(bt_report.anchored(("m7", "pkg/eligibility.py", "5"), {"m7": self.M7}, self.CH))

    def test_anchor_off_the_diff_or_wrong_row_fails(self):
        off = dict(self.M7, anchor={"line": 5, "endLine": 6})
        self.assertFalse(bt_report.anchored(("m7", "pkg/eligibility.py", "5"), {"m7": off}, self.CH))
        self.assertFalse(bt_report.anchored(("m7", "pkg/eligibility.py", "9"), {"m7": self.M7}, self.CH))
        self.assertFalse(bt_report.anchored(("m8", "pkg/eligibility.py", "5"), {"m7": self.M7}, self.CH))
        self.assertFalse(bt_report.anchored(("m7", "pkg/eligibility.py", "5"), {}, self.CH))

    def test_prose_repeating_a_row_citation_is_not_excused(self):
        body = self.ROW + "\nSee pkg/eligibility.py:5 for the case.\n"
        self.assertEqual(bt_report.off_diff(body, {"m7": self.M7}, self.CH), ["pkg/eligibility.py:5"])
        self.assertEqual(bt_report.off_diff(self.ROW, {"m7": self.M7}, self.CH), [])

    def test_two_rows_on_one_file_line_are_each_judged(self):
        other = self.ROW.replace("m7", "m9")
        off = dict(self.M7, id="m9", anchor={"line": 5, "endLine": 6})
        both = self.ROW + "\n" + other
        self.assertEqual(bt_report.off_diff(both, {"m7": self.M7, "m9": off}, self.CH), ["pkg/eligibility.py:5"])
        self.assertEqual(bt_report.off_diff(both, {"m7": self.M7, "m9": dict(self.M7, id="m9")}, self.CH), [])

    def test_wide_anchor_or_line_outside_it_fails(self):
        wide = dict(self.M7, anchor={"line": 1, "endLine": bt_report.MAX_ANCHOR_LINES + 1})
        self.assertFalse(bt_report.anchored(("m7", "pkg/eligibility.py", "5"), {"m7": wide}, self.CH))
        short = dict(self.M7, anchor={"line": 3, "endLine": 4})
        self.assertFalse(bt_report.anchored(("m7", "pkg/eligibility.py", "5"), {"m7": short}, self.CH))


if __name__ == "__main__":
    unittest.main()
