/**
 * Every cannot-measure class through the whole hook (input, base, policy, state, rounds,
 * envelope), with the engine replaced by a recorded report built by the real report model:
 *
 * - repo-caused codes block once, count as the round, then allow with a NOT MEASURED notice;
 *   never a PASS word (PLAN §4.2, R11, R12, P8-7; N-B6-1..4-HK wording, N-PM-3, TC-SCP-046 (A));
 * - environment codes allow with one line and its fix (TC-HK-011), a thrown internal error too;
 * - an environment code the change caused (R-PM4 `changedInput`) blocks once (N-PM-10);
 * - `hook.blockOn` from the base config (TC-HK-003), `hook.maxRounds` from the base, never the
 *   working tree (TC-HK-016), T08 errors and warns (TC-SCP-046 (B), (C)).
 */
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ErrorCode } from "../../src/core/errors.ts";
import { WouldfailError } from "../../src/core/errors.ts";
import type { MutantStatus } from "../../src/core/mutant-types.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { EngineResult } from "../../src/hook/engine.ts";
import { validStdout } from "../../src/hook/output.ts";
import { buildReport, type ReportInput } from "../../src/report/index.ts";
import { type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { hookRepo, readHookState, readLastReport, stdoutJson, stop } from "../harness/hook.ts";
import { measured, reportInput } from "../harness/report.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const SRC = "export function f(a: number): number {\n  return a + 1;\n}\n";

function repo(config?: string, worktreeConfig?: string): FixtureRepo {
  const base: Record<string, string> = { "src/a.ts": SRC };
  if (config !== undefined) {
    base["wouldfail.config.json"] = config;
  }
  const worktree: Record<string, string> = { "src/a.ts": SRC.replace("a + 1", "a - 1") };
  if (worktreeConfig !== undefined) {
    worktree["wouldfail.config.json"] = worktreeConfig;
  }
  const r = hookRepo({ base, worktree });
  repos.push(r);
  return r;
}

const hookInput = (overrides: Partial<ReportInput> = {}): ReportInput =>
  reportInput({
    context: "hook",
    settings: {
      mode: "gate",
      failOn: "fail",
      failOnUnmeasured: false,
      thresholds: { warnBelow: 0.8, failBelow: 0.6, minMutants: 5, fileFloor: "warn" },
      caps: { maxMutants: 25, maxMutantsPerLine: 2, budgetSec: 120 },
    },
    ...overrides,
  });

function errorReport(code: ErrorCode, changedInput: boolean = false): EngineResult {
  const report = buildReport(
    hookInput({
      errors: [
        {
          code,
          message: `recorded ${code} cause`,
          ...(changedInput
            ? {
                changedInput: {
                  path: "package.json",
                  what: "this change to package.json changes the runner pin, so the change cannot be measured",
                },
              }
            : {}),
        },
      ],
    }),
  ).report;
  return { kind: "report", report };
}

function scored(statuses: MutantStatus[], overrides: Partial<ReportInput> = {}): EngineResult {
  const input = measured({ "src/a.ts": statuses }, { context: "hook", ...overrides });
  return { kind: "report", report: buildReport(input).report };
}

const REPO_CAUSED: ErrorCode[] = [
  "WF-E306",
  "WF-E307",
  "WF-E309",
  "WF-E312",
  "WF-E314",
  "WF-E317",
  "WF-E318",
  "WF-E319",
  "WF-E320",
  "WF-E321",
  "WF-E323",
];
const ENVIRONMENT: ErrorCode[] = [
  "WF-E303",
  "WF-E304",
  "WF-E305",
  "WF-E308",
  "WF-E310",
  "WF-E311",
  "WF-E315",
];

describe("repo-caused errors block once (PLAN §4.2, R12, P8-7)", () => {
  it.each(REPO_CAUSED)(
    "%s: Stop 1 blocks naming the code; Stop 2 allows NOT MEASURED, no PASS",
    async (code) => {
      const r = repo('{ "hook": { "maxRounds": 3 } }');
      const engine = () => errorReport(code);
      const first = await stop(r, { engine });
      expect(first.decision.action).toBe("block");
      const reason = stdoutJson(first).reason ?? "";
      expect(reason.split("\n")[0]).toMatch(new RegExp(`^## wouldfail: NOT MEASURED.* · ${code}$`));
      expect(reason).toContain(`ERROR ${code} repo`);
      expect(reason).not.toMatch(/\bPASS\b/);
      // maxRounds 3, but one cause blocks once per episode (P8-7).
      const second = await stop(r, { engine, stopHookActive: true });
      expect(second.decision.action).toBe("allow");
      const notice = stdoutJson(second).systemMessage ?? "";
      expect(notice).toContain(`NOT MEASURED (${code})`);
      expect(notice).not.toMatch(/\bPASS\b/);
      expect(readLastReport(r).summary.error?.class).toBe("repo");
    },
  );

  it("Codex gets the same block, then a silent stdout with the notice on stderr", async () => {
    const r = repo();
    const engine = () => errorReport("WF-E314");
    const first = await stop(r, { harness: "codex", engine });
    expect(JSON.parse(first.stdout)).toMatchObject({ decision: "block" });
    const second = await stop(r, { harness: "codex", engine, stopHookActive: true });
    expect(second.stdout).toBe("");
    expect(second.stderr).toContain("NOT MEASURED (WF-E314)");
  });
});

describe("environment errors allow with one line (TC-HK-011)", () => {
  it.each(ENVIRONMENT)("%s: allowed with NOT MEASURED and its fix, no block", async (code) => {
    const r = repo();
    const result = await stop(r, { engine: () => errorReport(code) });
    expect(result.decision.action).toBe("allow");
    const notice = stdoutJson(result).systemMessage ?? "";
    expect(notice).toContain(`NOT MEASURED (${code})`);
    expect(notice).toContain("fix: ");
    expect(notice).not.toMatch(/\bPASS\b/);
  });

  it("R-PM4 / N-PM-10: the same code caused by the change blocks once", async () => {
    const r = repo();
    const result = await stop(r, { engine: () => errorReport("WF-E304", true) });
    expect(result.decision.action).toBe("block");
    expect(readLastReport(r).tamper.map((t) => t.rule)).toContain("T08.unmeasurable");
  });

  it("an internal error (exit-4 class) and a thrown error allow with one line", async () => {
    const r = repo();
    const internal = await stop(r, { engine: () => errorReport("WF-E401") });
    expect(internal.decision.action).toBe("allow");
    const thrown = await stop(r, {
      session: "thrown",
      engine: () => ({
        kind: "error",
        error: new WouldfailError("WF-E401", "internal error: boom"),
      }),
    });
    expect(thrown.decision.action).toBe("allow");
    expect(stdoutJson(thrown).systemMessage).toContain("NOT MEASURED (WF-E401)");
  });
});

describe("policy from the base config (TC-HK-003, TC-HK-016, TC-SCP-046)", () => {
  const warn = () =>
    scored([
      ..."kkkkkkk".split("").map(() => "killed" as const),
      "survived",
      "survived",
      "survived",
    ]);

  it("TC-HK-003: a warn blocks at the default blockOn and is allowed with blockOn fail", async () => {
    const first = await stop(repo(), { engine: warn });
    expect(stdoutJson(first).decision).toBe("block");
    expect(stdoutJson(first).reason).toMatch(/^## wouldfail: WARN/);
    const relaxed = await stop(repo('{ "hook": { "blockOn": "fail" } }'), { engine: warn });
    expect(relaxed.decision.action).toBe("allow");
    expect(stdoutJson(relaxed).systemMessage).toContain("(below hook.blockOn: fail)");
  });

  it("TC-HK-016: the working tree cannot raise or lower maxRounds; the base value counts", async () => {
    const raised = repo(undefined, '{ "hook": { "maxRounds": 3 } }');
    const fail = () => scored(["survived", "survived", "survived", "survived", "survived"]);
    expect((await stop(raised, { engine: fail })).decision.action).toBe("block");
    expect((await stop(raised, { engine: fail, stopHookActive: true })).decision.action).toBe(
      "allow",
    );
    const lowered = repo('{ "hook": { "maxRounds": 2 } }', '{ "hook": { "maxRounds": 1 } }');
    expect((await stop(lowered, { engine: fail })).decision.action).toBe("block");
    expect((await stop(lowered, { engine: fail, stopHookActive: true })).decision.action).toBe(
      "block",
    );
    expect(readHookState(lowered).sessions["claude:s-1"]?.roundsBlocked).toBe(2);
  });

  it("TC-SCP-046 (B): a T08 error fails and blocks with the finding; (C) a T08 warn blocks only at blockOn warn", async () => {
    const t08 = (severity: "error" | "warn") => () =>
      scored(["killed", "killed", "killed", "killed", "killed"], {
        tamper: [
          {
            rule: "T08",
            severity,
            file: "src/gen.ts",
            line: 0,
            span: "file",
            baseLine: null,
            message: "this change makes src/gen.ts look generated",
            evidence: "// @generated",
            fix: "keep the file in scope",
          },
        ],
      });
    const b = await stop(repo(), { engine: t08("error") });
    expect(stdoutJson(b).reason).toContain("TAMPER T08 error src/gen.ts");
    const c = await stop(repo(), { engine: t08("warn") });
    expect(stdoutJson(c).decision).toBe("block");
    const cRelaxed = await stop(repo('{ "hook": { "blockOn": "fail" } }'), { engine: t08("warn") });
    expect(cRelaxed.decision.action).toBe("allow");
    expect(stdoutJson(cRelaxed).systemMessage).toContain("T08 warn src/gen.ts");
  });

  it("the written report is report v1 with the hook context and notices (OQ-07, P8-11)", async () => {
    const r = repo('{ "hook": { "maxRounds": 9 } }');
    await stop(r, { engine: warn });
    const report: ReportV1 = readLastReport(r);
    expect(report.notices.map((n) => n.code)).toEqual(["WF-W101"]);
  });
});

describe("TC-SCP-046 on the real engine (A) and (B)", () => {
  const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
  const A_BASE = "export function add(a: number) {\n  return a + 1;\n}\n";
  const A_HEAD = "export function add(a: number) {\n  return a + 2;\n}\n";
  const CAP =
    "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n";
  // Kills every mutant of src/cap.ts, the other changed file.
  const STRONG =
    'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(3, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\n';

  function real(head: string | Buffer): FixtureRepo {
    const r = hookRepo({
      base: {
        "package.json": PKG,
        "src/a.ts": A_BASE,
        "src/cap.ts": "export const x = 1;\n",
        "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      head: { "src/a.ts": head, "src/cap.ts": CAP, "test/cap.test.ts": STRONG },
    });
    repos.push(r);
    if (!linkDeps(r, "vitest@4.1.12")) {
      symlinkSync(join(ROOT, "node_modules"), join(r.dir, "node_modules"));
    }
    return r;
  }

  it("(A) a NUL byte in a source file: blocks once naming WF-E319 and the file, then allows with a notice", async () => {
    const nul = Buffer.concat([
      Buffer.from(`${A_HEAD}// a`),
      Buffer.from([0]),
      Buffer.from(" b\n"),
    ]);
    const r = real(nul);
    const first = await stop(r);
    expect(first.decision.action).toBe("block");
    const reason = stdoutJson(first).reason ?? "";
    expect(reason).toContain("WF-E319");
    expect(reason).toContain("src/a.ts");
    expect(reason).not.toMatch(/\bPASS\b/);
    expect(readLastReport(r).summary.error).toMatchObject({ code: "WF-E319", class: "repo" });
    const second = await stop(r, { stopHookActive: true });
    // In process there is no exit code: the hook resolved with one valid envelope. The exit
    // code itself (always 0) is TC-HK-033, through the real bin.
    expect(validStdout(first.stdout) && validStdout(second.stdout)).toBe(true);
    expect(second.decision.action).toBe("allow");
    expect(second.decision.notices.join("\n")).toContain("WF-E319");
    expect(second.stdout).not.toMatch(/\bPASS\b/);
  }, 240_000);

  it("(B) an @generated marker on a file that is source at base: a FAIL that blocks with the T08 finding", async () => {
    const r = real(`// @generated\n${A_HEAD}`);
    const first = await stop(r);
    expect(validStdout(first.stdout)).toBe(true);
    expect(first.decision.action).toBe("block");
    const reason = stdoutJson(first).reason ?? "";
    expect(reason).toMatch(/^## wouldfail: FAIL/);
    expect(reason).toMatch(/TAMPER T08 error src\/a\.ts/);
    const report = readLastReport(r);
    expect(report.summary.verdict).toBe("fail");
    expect(report.tamper).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: "T08", severity: "error", file: "src/a.ts" }),
      ]),
    );
  }, 240_000);
});
