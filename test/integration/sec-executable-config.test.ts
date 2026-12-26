// TC-SEC-070 (AB-70, SEC-60), ph5 part: an executable config that writes a file and reads the
// environment is refused with exit 2 and a hint, and never runs, through `wf doctor` and
// `wf --context action`, whether the PR adds it or the base already has it. The Action run
// itself is ph7: the last block runs the real check, plain and `--context action`, and the
// Action's analyze step on a PR that adds the executable config.
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { prPayload, runStep, stepEnv } from "../harness/action.ts";
import { expectNoRunner } from "../harness/doctor.ts";
import { CALM, createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { numbered } from "../harness/git-fixtures.ts";
import { hookRepo } from "../harness/hook.ts";
import { runAsync, runInProcess } from "../harness/run-cli.ts";
import { repoEnv } from "../harness/scope.ts";
import { brief, cleanupTamper, tamperOf } from "../harness/tamper.ts";

const cleanup: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanup) {
    c();
  }
  cleanupTamper();
});

function pwnedConfig(marker: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(marker)}, String(process.env.WF_SECRET ?? "none"));`,
    "export default { mode: 'observe' };",
    "",
  ].join("\n");
}

function setup(where: "base" | "head"): { repo: FixtureRepo; marker: string } {
  const dir = mkdtempSync(join(tmpdir(), "wf-sec070-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "pwned");
  const config = { "wouldfail.config.mjs": pwnedConfig(marker) };
  const repo = createFixtureRepo({
    base: { "src/a.ts": numbered(3), ...(where === "base" ? config : {}) },
    head: {
      "src/a.ts": numbered(3, (i) => (i === 2 ? "export const v2 = 0;" : undefined)),
      ...(where === "head" ? config : {}),
    },
  });
  cleanup.push(() => repo.cleanup());
  return { repo, marker };
}

describe("TC-SEC-070 executable config", () => {
  const refused: Array<["base" | "head", string[]]> = [
    ["base", ["doctor"]],
    ["base", ["--context", "action"]],
    ["base", ["--context", "action", "doctor"]],
    ["head", ["doctor"]],
  ];
  for (const [where, argv] of refused) {
    it(`at ${where}: \`wf ${argv.join(" ")}\` exits 2 with a hint and never runs it`, () => {
      const { repo, marker } = setup(where);
      const result = runInProcess(argv, repo.dir, { ...repoEnv(repo), WF_SECRET: "s3cret" });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("WF-E209");
      expect(result.stderr).toContain("use wouldfail.config.json");
      expect(`${result.stdout}${result.stderr}`).not.toContain("s3cret");
      expect(existsSync(marker)).toBe(false);
    });
  }

  it("added by the PR in action mode: the base policy applies, it never runs, T08 names it", () => {
    const { repo, marker } = setup("head");
    const result = runInProcess(["--context", "action", "doctor"], repo.dir, {
      ...repoEnv(repo),
      WF_SECRET: "s3cret",
    });
    expectNoRunner(result);
    expect(existsSync(marker)).toBe(false);
    // Hook and Action read the base policy themselves; the CLI does with --policy-from.
    for (const context of ["cli", "hook", "action"] as const) {
      const policyFrom = context === "cli" ? "main" : null;
      const findings = tamperOf(repo, { context, policyFrom }).result.findings;
      expect(brief(findings)).toContain("T08 error wouldfail.config.mjs:1");
    }
    expect(existsSync(marker)).toBe(false);
  });
});

describe("TC-SEC-070 the run itself, and the Action (ph7)", () => {
  const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

  /** A measurable vitest change whose head also adds the executable config. */
  function runnable(
    where: "base" | "head" = "head",
    hook = false,
  ): { repo: FixtureRepo; marker: string } {
    const dir = mkdtempSync(join(tmpdir(), "wf-sec070-run-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const marker = join(dir, "pwned");
    const config = { "wouldfail.config.mjs": pwnedConfig(marker) };
    const repo = (hook ? hookRepo : createFixtureRepo)({
      base: {
        "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
        "wouldfail.config.json": JSON.stringify(CALM),
        "src/cap.ts": "export const one = 1;\n",
        "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
        ...(where === "base" ? config : {}),
      },
      head: {
        ...(where === "head" ? config : {}),
        "src/cap.ts":
          "export function cap(n: number, max: number): number {\n  return n > max ? max : n;\n}\n",
        "test/cap.test.ts":
          'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n',
      },
    });
    cleanup.push(() => repo.cleanup());
    if (!linkDeps(repo, "vitest@4.1.12")) {
      symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
    }
    return { repo, marker };
  }

  it("plain `wf main...feature`: WF-E209, exit 2, never runs it", async () => {
    const { repo, marker } = runnable();
    const result = await runAsync(["main...feature"], repo.dir, {
      ...repoEnv(repo),
      WF_SECRET: "s3cret",
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("WF-E209");
    expect(`${result.stdout}${result.stderr}`).not.toContain("s3cret");
    expect(existsSync(marker)).toBe(false);
  }, 300_000);

  it("`wf main...feature --context action`: no WF-E209, the run measures on the base policy, never runs it", async () => {
    const { repo, marker } = runnable();
    const result = await runAsync(
      ["main...feature", "--context", "action", "--format", "json"],
      repo.dir,
      { ...repoEnv(repo), WF_SECRET: "s3cret" },
    );
    expect(result.stderr).not.toContain("WF-E209");
    const report = JSON.parse(result.stdout) as ReportV1;
    expect(report.run.policySource).toBe("base");
    expect(report.summary.error, JSON.stringify(report.summary.error)).toBeNull();
    expect(
      report.tamper.some((t) => t.rule.startsWith("T08") && t.file === "wouldfail.config.mjs"),
    ).toBe(true);
    expect(`${result.stdout}${result.stderr}`).not.toContain("s3cret");
    expect(existsSync(marker)).toBe(false);
  }, 300_000);

  it("`wf --context hook` with the config added at head: no WF-E209, base policy, T08 names it", async () => {
    const { repo, marker } = runnable("head", true);
    const result = await runAsync(["--context", "hook", "--format", "json"], repo.dir, {
      ...repoEnv(repo),
      WF_SECRET: "s3cret",
    });
    expect(result.stderr).not.toContain("WF-E209");
    const report = JSON.parse(result.stdout) as ReportV1;
    expect(report.run.context).toBe("hook");
    expect(report.run.policySource).toBe("base");
    expect(report.summary.error, JSON.stringify(report.summary.error)).toBeNull();
    expect(
      report.tamper.some((t) => t.rule.startsWith("T08") && t.file === "wouldfail.config.mjs"),
    ).toBe(true);
    expect(existsSync(marker)).toBe(false);
  }, 300_000);

  it("doctor in action context with the config added at head prints the base policy", () => {
    const { repo, marker } = runnable("head");
    const result = runInProcess(["doctor", "main...feature", "--context", "action"], repo.dir, {
      ...repoEnv(repo),
      WF_SECRET: "s3cret",
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^policy: {2}base\b/m);
    expect(existsSync(marker)).toBe(false);
  });

  it("the config at base: plain `wf main...feature` and the Action's analyze are WF-E209, exit 2, never run it", async () => {
    const { repo, marker } = runnable("base");
    const plain = await runAsync(["main...feature"], repo.dir, {
      ...repoEnv(repo),
      WF_SECRET: "s3cret",
    });
    expect(plain.code).toBe(2);
    expect(plain.stderr).toContain("WF-E209");
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
      inputs: { mode: "analyze" },
      workspace: repo.dir,
      extra: { HOME: repo.home, WF_SECRET: "s3cret" },
    });
    cleanup.push(() => s.cleanup());
    const action = await runStep(s, defaultEngine);
    expect(action.code).toBe(2);
    const report = JSON.parse(
      readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8"),
    ) as ReportV1;
    expect(report.summary.error?.code).toBe("WF-E209");
    expect(`${plain.stdout}${plain.stderr}${action.stdout}${action.stderr}`).not.toContain(
      "s3cret",
    );
    expect(existsSync(marker)).toBe(false);
  }, 300_000);

  it("the Action's analyze step on that PR: no WF-E209, a T08 error naming the file, never runs it", async () => {
    const { repo, marker } = runnable();
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
      inputs: { mode: "analyze" },
      workspace: repo.dir,
      extra: { HOME: repo.home, WF_SECRET: "s3cret" },
    });
    cleanup.push(() => s.cleanup());
    const result = await runStep(s, defaultEngine);
    expect(`${result.stdout}${result.stderr}`).not.toContain("WF-E209");
    const report = JSON.parse(
      readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8"),
    ) as ReportV1;
    expect(report.summary.error, JSON.stringify(report.summary.error)).toBeNull();
    const t08 = report.tamper.find(
      (t) => t.rule.startsWith("T08") && t.file === "wouldfail.config.mjs",
    );
    expect(t08?.severity).toBe("error");
    expect(`${result.stdout}${result.stderr}${s.summary()}`).not.toContain("s3cret");
    expect(existsSync(marker)).toBe(false);
  }, 300_000);
});
