/**
 * TC-ACT-026 (FR-80): the Action's `analyze` takes policy from the base ref. A pull request that
 * sets `failBelow: 0` in its own wouldfail.config.json runs with the base value, through the real
 * engine, the report says the policy came from the base, and the edit itself is a T08 error.
 */
import { readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { prPayload, runStep, stepEnv } from "../harness/action.ts";
import { CALM, createFixtureRepo, linkDeps } from "../harness/fixture-repo.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) {
    clean();
  }
});

describe("TC-ACT-026 base-ref policy in the Action", () => {
  it("a PR that sets failBelow: 0 runs with the base value; the policy source is base", async () => {
    const repo = createFixtureRepo({
      base: {
        "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
        "wouldfail.config.json": JSON.stringify({
          ...CALM,
          thresholds: { failBelow: 70, warnBelow: 85 },
        }),
        "src/cap.ts": "export const one = 1;\n",
        "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      head: {
        "wouldfail.config.json": JSON.stringify({
          ...CALM,
          thresholds: { failBelow: 0, warnBelow: 0 },
        }),
        "src/cap.ts":
          "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n",
        "test/cap.test.ts":
          'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n',
      },
    });
    cleanups.push(() => repo.cleanup());
    if (!linkDeps(repo, "vitest@4.1.12")) {
      symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
    }
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
      inputs: { mode: "analyze" },
      workspace: repo.dir,
      extra: { HOME: repo.home },
    });
    cleanups.push(() => s.cleanup());
    const result = await runStep(s, defaultEngine);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(
      readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8"),
    ) as ReportV1;
    expect(report.summary.error, JSON.stringify(report.summary.error)).toBeNull();
    expect(report.run.policySource).toBe("base");
    expect(report.run.thresholds.failBelow).toBe(0.7);
    expect(report.run.thresholds.warnBelow).toBe(0.85);
    // The loosening edit itself is a T08 error naming the config file (src/tamper/t08/policy.ts).
    const t08 = report.tamper.find(
      (t) => t.rule.startsWith("T08") && t.file === "wouldfail.config.json",
    );
    expect(t08?.severity, JSON.stringify(report.tamper)).toBe("error");
  }, 600_000);
});
