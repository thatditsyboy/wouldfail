"""DX-3: the mutagate 1.0.0-rc.1 and Supercov 5.1.0 parsers in bench/corpus/harness/score.py, on recorded samples
(samples/README.md) and on fixture-shaped outputs built from the same schemas. No competitor is run."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
CORPUS = HERE.parents[1] / "corpus"
SAMPLES = HERE / "samples"
sys.path.insert(0, str(HERE.parent))

import bt_report  # noqa: E402

SC = bt_report.load_score_module()
GT = SC.GT


def setUpModule():
    if not (CORPUS / "build" / "fx-vitest-ts").is_dir():
        subprocess.run([sys.executable, "-I", str(CORPUS / "build.py")], check=True, stdout=subprocess.DEVNULL)


def write(base, out, **files):
    Path(str(base) + ".out").write_text(out)
    for suffix, text in files.items():
        Path(str(base) + "." + suffix.replace("_", ".")).write_text(text)


def meta(fx, br, rc=0):
    return {"tool": "x", "fixture": fx, "branch": br, "run": "r1", "rc": rc, "wall_s": 1.0}


def labelled(fx, br="agent-pr"):
    return GT["fixtures"][fx]["branches"][br]["lines"]


class MutagateRc1(unittest.TestCase):
    def test_recorded_golden_results(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "fx-vitest-ts.agent-pr.r1"
            write(base, (SAMPLES / "mutagate-rc1-golden.out").read_text())
            norm = SC.p_mutagate_rc(base, "fx-vitest-ts", meta("fx-vitest-ts", "agent-pr", 1))
        results = SC.mutagate_results((SAMPLES / "mutagate-rc1-golden.out").read_text())
        survivors = [s for r in results for s in r["survivors"]]
        self.assertEqual(len(results), 2)
        self.assertEqual(len(norm["mutants"]), len({s["id"] for s in survivors}))
        self.assertEqual(norm["verdict"], "fail")  # both targets "below"
        self.assertEqual(norm["extra"]["target_statuses"], ["below", "below"])
        want_nocov = sum(s.get("status") == "NO_COVERAGE" for s in survivors)
        self.assertEqual(sum(m["status"] == "nocov" for m in norm["mutants"]), want_nocov)
        self.assertTrue(all(m["status"] in ("survived", "nocov") for m in norm["mutants"]))
        self.assertTrue({m["file"] for m in norm["mutants"]} <= {"pricing.ts", "pricing.py"})

    def test_fixture_shaped_result_scores_every_weak_line(self):
        fx = "fx-vitest-ts"
        survivors = [{"id": f"{i:040x}", "file": x["file"], "line": x["line"], "method": "", "mutator": "EqualityOperator",
                      "plain": "x", "severity": 0, "in_diff": True, "waived": False,
                      "status": "NO_COVERAGE" if x["label"] == "UNCOVERED" else "SURVIVED"}
                     for i, x in enumerate(labelled(fx)) if x["label"] in ("WEAK", "UNCOVERED")]
        result = {"schema": 1, "target": "src/x.ts", "language": "typescript", "runner": "stryker", "status": "below",
                  "survivors": survivors, "killed": 9, "survived": len(survivors)}
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / f"{fx}.agent-pr.r1"
            write(base, "=== test/x.test.ts\n" + json.dumps(result) + "\n=== rc=1\n")
            m = meta(fx, "agent-pr", 1)
            score = SC.score_run("mutagate-rc1", m, SC.p_mutagate_rc(base, fx, m))
        lab = score["labels"]
        self.assertEqual(lab["WEAK"]["flagged"] + lab["UNCOVERED"]["flagged"], 22)
        self.assertEqual(score["false_flags"], [])
        self.assertEqual(score["verdict"], "fail")

    def test_pending_ambiguous_and_error_targets(self):
        lines = [json.dumps({"target": "a.ts", "status": "pending", "message": "m"}),
                 json.dumps({"ambiguous": True, "test": "t.ts", "message": "m"}),
                 json.dumps([{"schema": 1, "status": "error", "error": "boom", "survivors": []},
                             {"schema": 1, "status": "pass", "survivors": []}])]
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "fx-jest-js.clean-pr.r1"
            write(base, "\n".join(lines) + "\n")
            norm = SC.p_mutagate_rc(base, "fx-jest-js", meta("fx-jest-js", "clean-pr"))
        self.assertEqual(norm["extra"]["unresolved"], ["a.ts", "t.ts"])
        self.assertEqual(norm["extra"]["target_statuses"], ["error", "pass"])
        self.assertEqual(norm["verdict"], "pass")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "fx-jest-js.clean-pr.r1"
            write(base, json.dumps({"schema": 1, "status": "error", "error": "x", "survivors": []}) + "\n")
            self.assertEqual(SC.p_mutagate_rc(base, "fx-jest-js", meta("fx-jest-js", "clean-pr"))["verdict"], "error")


STATUS_FOR = {"STRONG": "killed", "TIMEOUT": "timeout", "EQUIV": "equivalent", "WEAK": "survived",
              "UNCOVERED": "not-reached"}


def supercov_record(file, line, status, end=None, n=0):
    return {"id": f"{file}:{line}:1-{end or line}:9:EqualityOperator:{n}", "file": file,
            "span": {"start": [line, 1], "end": [end or line, 9]}, "mutator": "EqualityOperator", "original": "a < b",
            "replacement": "a <= b", "status": status, "weak": {}, "strong": None, "stryker": None}


class Supercov(unittest.TestCase):
    def test_documented_record_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "fx-vitest-ts.agent-pr.r1"
            reply = {"run": "r-1", "summary": {"mutants": 1, "killed": 0, "timeout": 0, "survived": 0}}
            write(base, "vitest output\n" + json.dumps(reply) + "\n",
                  mutants_jsonl=(SAMPLES / "supercov-doc-record.jsonl").read_text())
            norm = SC.p_supercov(base, "fx-vitest-ts", meta("fx-vitest-ts", "agent-pr"))
        (m,) = norm["mutants"]
        self.assertEqual((m["file"], m["line"], m["status"], m["op"]),
                         ("server/services/billing.ts", 42, "other", "EqualityOperator"))  # weak only: no verdict
        self.assertEqual(m["desc"], "a < b -> a <= b")
        self.assertEqual(norm["extra"]["run"], "r-1")
        self.assertIsNone(norm["verdict"])

    def test_fixture_shaped_run_scores_like_ground_truth(self):
        fx = "fx-jest-js"
        recs = [supercov_record(x["file"], x["line"], STATUS_FOR[x["label"]], n=i) for i, x in enumerate(labelled(fx))]
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / f"{fx}.agent-pr.r1"
            write(base, json.dumps({"run": "r", "summary": {"mutationScore": 0.5}}) + "\n",
                  mutants_jsonl="".join(json.dumps(r) + "\n" for r in recs))
            m = meta(fx, "agent-pr")
            norm = SC.p_supercov(base, fx, m)
            score = SC.score_run("supercov", m, norm)
        lab = score["labels"]
        self.assertEqual(lab["WEAK"]["flagged"] + lab["UNCOVERED"]["flagged"], 11)
        self.assertEqual(score["false_flags"], [])
        self.assertEqual(lab["EQUIV"]["flagged"], 0)
        self.assertEqual(score["timeout_mutants"], 1)
        self.assertEqual(norm["score"], 0.5)

    def test_multiline_span_counts_on_the_changed_line(self):
        fx = "fx-vitest-ts"
        changed = SC.changed_map(fx, "agent-pr")
        f = "src/eligibility.ts"
        line = max(changed[f])
        start = next(x for x in range(line - 1, 0, -1) if x not in changed[f])
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / f"{fx}.agent-pr.r1"
            write(base, json.dumps({"run": "r"}) + "\n", mutants_jsonl=json.dumps(supercov_record(f, start, "survived", end=line)) + "\n")
            (m,) = SC.p_supercov(base, fx, meta(fx, "agent-pr"))["mutants"]
        self.assertEqual(m["line"], next(x for x in range(start, line + 1) if x in changed[f]))

    def test_verdicts(self):
        cases = [({"run": "r", "error": {"message": "x"}}, 0, "error"), ({"run": "r", "gate": {"failed": True}}, 1, "fail"),
                 ({"run": "r", "summary": {}}, 2, "error"), ({"run": "r", "summary": {}}, 0, None)]
        for reply, rc, want in cases:
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp) / "fx-vitest-ts.agent-pr.r1"
                write(base, json.dumps(reply) + "\n")
                self.assertEqual(SC.p_supercov(base, "fx-vitest-ts", meta("fx-vitest-ts", "agent-pr", rc))["verdict"], want)

    @unittest.skipIf(os.name != "posix", "bash harness")
    def test_run_tool_wiring_with_a_stand_in_binary(self):
        """run_tool.sh's supercov case and its post-processing, against a stand-in that answers like 5.1.0."""
        with tempfile.TemporaryDirectory() as tmp:
            tools = Path(tmp) / "tools"
            bindir = tools / "supercov-5.1.0" / "package" / "bin"
            bindir.mkdir(parents=True)
            log = Path(tmp) / "calls.log"
            stub = bindir / "supercov"
            stub.write_text(f"""#!/usr/bin/env bash
echo "$*" >> {log}
if [ "$1" = mutants ]; then echo "test output"; echo '{{"run":"run-7","summary":{{"mutants":1}}}}'; exit 0; fi
if [ "$1" = runs ]; then
  while [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done
  echo '{json.dumps(supercov_record("src/backoff.ts", 8, "killed"))}' > "$out"; exit 0
fi
exit 9
""")
            stub.chmod(0o755)
            env = {**os.environ, "BENCH_TOOLS": str(tools), "BENCH_RESULTS": f"{tmp}/res", "BENCH_ROOT": tmp,
                   "BENCH_DEPS": f"{tmp}/deps"}
            subprocess.run(["bash", str(CORPUS / "harness" / "run_tool.sh"), "supercov", "fx-vitest-ts", "agent-pr", "r1"],
                           env=env, check=True, capture_output=True)
            calls = log.read_text().splitlines()
            self.assertEqual(calls[0], "mutants --diff main --json -- vitest run")
            self.assertTrue(calls[1].startswith("runs run-7 mutants --diff main --format jsonl --output "))
            base = Path(tmp) / "res" / "supercov" / "fx-vitest-ts.agent-pr.r1"
            norm = SC.p_supercov(base, "fx-vitest-ts", json.loads(Path(str(base) + ".meta.json").read_text()))
            self.assertEqual([(m["file"], m["line"], m["status"]) for m in norm["mutants"]], [("src/backoff.ts", 8, "killed")])


class Registry(unittest.TestCase):
    def test_parsers_and_run_order(self):
        self.assertIs(SC.PARSERS["mutagate-rc1"], SC.p_mutagate_rc)
        self.assertIs(SC.PARSERS["supercov"], SC.p_supercov)
        run_sh = (CORPUS / "run.sh").read_text()
        self.assertIn("mutagate-rc1 supercov", run_sh)
        self.assertIn("5acc7fadd886b277b27c07d84cab4ca724f019b555107c3948516140fec5705f", run_sh)
        self.assertIn("1dc7353b88fdf198f2ba5b85fc0a8cd3a0c497a3e9997614417f805808f8d252", run_sh)
        self.assertIn("ae273e75fe7c74939e1cdd8a0a19963707bfa78be32c5e108b633bb51734631a", run_sh)


if __name__ == "__main__":
    unittest.main()
