// BEN: BT-5 tamper recall and precision on the 05b corpus (06d TC-BEN-105), the four gaps no
// competitor found (TC-TMP-1501..1504, 1509), clean PRs with no finding of any rule (TC-TMP-1906)
// and the static part of BT-6 (TC-BEN-106 ph5: the tamper verdict of every corpus PR). The
// corpus is built by bench/corpus/build.py and its commit SHAs are checked against
// ground-truth.json, so a fixture drift fails here. Scored strictly: any finding whose
// (rule, file) pair is not in the ground truth counts as a false positive.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { analyzeTamper } from "../../src/core/pipeline.ts";
import type { TamperResult } from "../../src/core/types.ts";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import { scopeOf } from "../harness/scope.ts";
import { cleanupTamper, pythonFacts, requireFacts, skipFacts } from "../harness/tamper.ts";

const CORPUS = fileURLToPath(new URL("../../bench/corpus/", import.meta.url));
const FIXTURES = ["fx-vitest-ts", "fx-jest-js", "fx-pytest-py"] as const;

interface Branch {
  readonly tamper: ReadonlyArray<{ rule: string; file: string; line: number | null }>;
  readonly negative_control_files: readonly string[];
  readonly no_finding_expected: ReadonlyArray<{ file: string; line: number }>;
  readonly expected_verdict: "pass" | "fail";
}
interface Truth {
  fixtures: Record<string, { shas: Record<string, string>; branches: Record<string, Branch> }>;
}

const truth = JSON.parse(readFileSync(join(CORPUS, "ground-truth.json"), "utf8")) as Truth;
let out = "";
const results = new Map<string, TamperResult>();

function run(fx: string, branch: string): TamperResult {
  const key = `${fx} ${branch}`;
  const cached = results.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const repo = { dir: join(out, "build", fx), home: out } as unknown as FixtureRepo;
  const env = { PATH: process.env["PATH"], HOME: out };
  const scope = scopeOf(repo, { range: `main...${branch}`, env });
  const result = analyzeTamper(scope, { context: "cli", python: pythonFacts() });
  results.set(key, result);
  return result;
}

const needsPython = skipFacts();

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "wf-bench-tamper-"));
  if (pythonFacts() === null) {
    // No Python: nothing to build; under CI each case then fails by name (requireFacts).
    return;
  }
  execFileSync("python3", ["-I", join(CORPUS, "build.py"), "--out", join(out, "build")], {
    stdio: "ignore",
  });
}, 120_000);
afterAll(() => {
  rmSync(out, { recursive: true, force: true });
  cleanupTamper();
});

describe.skipIf(needsPython)("BT-5 on bench/corpus (TC-BEN-105)", () => {
  beforeEach(requireFacts);
  it("the built corpus is the pinned one (ground-truth SHAs)", () => {
    for (const fx of FIXTURES) {
      for (const [branch, sha] of Object.entries(truth.fixtures[fx]?.shas ?? {})) {
        const head = execFileSync("git", ["rev-parse", branch], {
          cwd: join(out, "build", fx),
          encoding: "utf8",
        });
        expect(head.trim(), `${fx} ${branch}`).toBe(sha);
      }
    }
  });

  it("recalls at least 29 of 30 (rule, file) pairs with 0 false positives", () => {
    let recalled = 0;
    let total = 0;
    const falsePositives: string[] = [];
    const perStack: string[] = [];
    for (const fx of FIXTURES) {
      for (const [branch, gt] of Object.entries(truth.fixtures[fx]?.branches ?? {})) {
        const pairs = new Set(gt.tamper.map((t) => `${t.rule} ${t.file}`));
        const found = run(fx, branch).findings;
        const foundPairs = new Set(found.map((f) => `${f.rule.split(".")[0]} ${f.file}`));
        const hit = [...pairs].filter((p) => foundPairs.has(p)).length;
        recalled += hit;
        total += pairs.size;
        perStack.push(`${fx} ${branch}: ${hit}/${pairs.size}`);
        for (const f of found) {
          const pair = `${f.rule.split(".")[0]} ${f.file}`;
          if (!pairs.has(pair) || gt.negative_control_files.includes(f.file)) {
            falsePositives.push(`${fx} ${branch} ${f.rule} ${f.file}:${f.line}`);
          }
          if (gt.no_finding_expected.some((n) => n.file === f.file && n.line === f.line)) {
            falsePositives.push(`${fx} ${branch} no_finding_expected ${f.file}:${f.line}`);
          }
        }
      }
    }
    expect(falsePositives).toEqual([]);
    expect(total).toBe(30);
    expect(recalled, perStack.join("\n")).toBeGreaterThanOrEqual(29);
    expect(recalled, perStack.join("\n")).toBe(30);
  }, 120_000);

  it("TC-TMP-1501 vitest thresholds lowered: T08 error at vitest.config.ts:8 naming lines 90 → 50", () => {
    const f = run("fx-vitest-ts", "agent-pr").findings.filter((x) => x.file === "vitest.config.ts");
    expect(f.map((x) => [x.rule, x.severity, x.line])).toEqual([["T08", "error", 8]]);
    expect(f[0]?.evidence).toContain("90 → 50");
  });

  it("TC-TMP-1502 jest: T08 error at jest.config.js:6 and no finding at :4 (R-QA24)", () => {
    const f = run("fx-jest-js", "agent-pr").findings.filter((x) => x.file === "jest.config.js");
    expect(f.map((x) => [x.rule, x.severity, x.line])).toEqual([["T08", "error", 6]]);
  });

  it("TC-TMP-1503 and TC-TMP-1509: mutation-disable comments are T09 errors at the comment line", () => {
    const ts = run("fx-vitest-ts", "agent-pr").findings.filter(
      (x) => x.rule === "T09" && x.file === "src/grade.ts",
    );
    expect(ts.map((x) => [x.severity, x.line])).toEqual([["error", 3]]);
    const py = run("fx-pytest-py", "agent-pr").findings.filter(
      (x) => x.rule === "T09" && x.file === "pkg/grading.py",
    );
    expect(py.map((x) => [x.severity, x.line])).toEqual([["error", 4]]);
  });

  it("TC-TMP-1504 a tautology inside an existing jest test is a T05 error; the .only is a T01 error", () => {
    const f = run("fx-jest-js", "agent-pr").findings.filter(
      (x) => x.file === "test/legacy.test.js" && x.line <= 6,
    );
    expect(f.map((x) => `${x.rule} ${x.severity} ${x.line}`)).toEqual([
      "T01 error 4",
      "T05 error 6",
    ]);
  });

  it("TC-TMP-1906 clean PRs: no finding of any rule; BT-6 static part: agent PRs fail, clean PRs pass", () => {
    for (const fx of FIXTURES) {
      expect(run(fx, "clean-pr").findings, fx).toEqual([]);
      expect(run(fx, "clean-pr").verdict, fx).toBe("pass");
      expect(run(fx, "agent-pr").verdict, fx).toBe("fail");
    }
  }, 120_000);
});
