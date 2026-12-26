/**
 * TC-BEN-116 / BT-16: the hook's block reason on the corpus `agent-pr` branches, through the
 * real engine, against the checks in bench/hooks/feedback.mjs: size, never cut mid-sentence,
 * 0 out-of-diff items, 0 false positives on negative-control files, the equivalence escape line,
 * one probe per survivor. The loop-guard half (stop_hook_active, 0 trapped sessions) is
 * hook-engine.test.ts and the never-trap tests. The message is the interim one until the
 * Phase 6 merge (P8-17).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { feedbackChecks, worktreeChangedLines } from "../../bench/hooks/feedback.mjs";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import { readLastReport, stdoutJson, stop } from "../harness/hook.ts";
import { pytestPythons } from "../harness/python.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DEPS: Readonly<Record<string, string>> = {
  "fx-vitest-ts": join(root, "test", ".deps", "vitest@4.1.12", "node_modules"),
  "fx-jest-js": join(root, "test", ".deps", "jest@29.7.0", "node_modules"),
};
const truth = JSON.parse(
  readFileSync(join(root, "bench", "corpus", "ground-truth.json"), "utf8"),
) as {
  fixtures: Record<string, { branches: Record<string, { negative_control_files: string[] }> }>;
};
let work = "";
let build = "";

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "wf-bt16-"));
  build = join(work, "build");
  execFileSync("python3", ["-I", join(root, "bench", "corpus", "build.py"), "--out", build], {
    stdio: "ignore",
  });
}, 120_000);

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function agentPr(fx: string): FixtureRepo {
  const dir = join(work, fx);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  execFileSync("git", ["clone", "-q", join(build, fx), dir]);
  git("checkout", "-q", "main");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  execFileSync("git", ["apply", "--whitespace=nowarn"], {
    cwd: dir,
    input: git("diff", "main..origin/agent-pr"),
  });
  const deps = DEPS[fx];
  if (deps !== undefined) {
    symlinkSync(deps, join(dir, "node_modules"), "dir");
  }
  return { dir, home: work } as FixtureRepo;
}

/** The harness's pytest interpreter (never the system /usr/bin/python3, PS-20), if any. */
const PYTEST_PYTHON = pytestPythons()[0] ?? "";
const hasPytest = PYTEST_PYTHON !== "";
/** PATH for a case: the pytest fixture finds the pinned interpreter first. */
const pathFor = (fx: string) =>
  fx === "fx-pytest-py" && PYTEST_PYTHON.includes("/")
    ? `${dirname(PYTEST_PYTHON)}${delimiter}${process.env["PATH"] ?? ""}`
    : process.env["PATH"];

const CASES = [
  ["fx-vitest-ts", existsSync(DEPS["fx-vitest-ts"] ?? "")],
  ["fx-jest-js", existsSync(DEPS["fx-jest-js"] ?? "")],
  ["fx-pytest-py", hasPytest],
] as const;

describe("BT-16 agent feedback on the corpus agent-pr branches", () => {
  // A runner that is not installed here is a visible skip locally; under CI it is a failure.
  for (const [fx] of CASES.filter(([, available]) => !available)) {
    if (process.env["CI"] === undefined) {
      it(`${fx} (runner not installed)`, ({ skip }) => {
        skip(`NOT MEASURED: ${fx}'s runner is not installed here`);
      });
    } else {
      it(`${fx} (runner not installed)`, () => {
        expect.fail(`${fx}: its runner is not installed, and CI must run every corpus case`);
      });
    }
  }
  it.each(CASES.filter(([, available]) => available).map(([fx]) => [fx]))(
    "%s",
    async (fx) => {
      const repo = agentPr(fx);
      const started = Date.now();
      const result = await stop(repo, { env: { PATH: pathFor(fx), HOME: work } });
      // On any failed check, say how the Stop ended: an early error leaves lines out of the
      // reason, and the checks alone would not name it.
      const last = existsSync(join(repo.dir, ".git", "wouldfail", "last-report.json"))
        ? readLastReport(repo)
        : null;
      const s = last?.summary;
      const how = JSON.stringify({
        ms: Date.now() - started,
        verdict: s?.verdict ?? null,
        error: s?.error
          ? {
              code: s.error.code,
              class: s.error.class,
              message: s.error.message,
              causes: s.error.causes,
            }
          : null,
        canaries: last?.run.canaries ?? null,
        timing: last?.timing ?? null,
      });
      expect(result.decision.action, how).toBe("block");
      const reason = stdoutJson(result).reason ?? "";
      const checks = feedbackChecks({
        reason,
        stdout: result.stdout,
        changed: worktreeChangedLines(
          (args) => execFileSync("git", args, { cwd: repo.dir, encoding: "utf8" }),
          (path) => readFileSync(join(repo.dir, path), "utf8"),
          "main",
        ),
        negativeControls: truth.fixtures[fx]?.branches["agent-pr"]?.negative_control_files ?? [],
        // The run's own report, so a row is judged by its mutant's anchor (check 3).
        mutants: last?.mutants ?? [],
      });
      expect(checks, how).toMatchObject({
        withinSize: true,
        notCutMidSentence: true,
        outOfDiffItems: [],
        falsePositiveItems: [],
        equivalenceEscape: true,
        oneProbePerSurvivor: true,
      });
    },
    600_000,
  );
});
