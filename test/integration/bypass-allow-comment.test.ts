/**
 * TC-TMP-9007a variant (7) (QA item 13c): a testguard-style allow comment (`// wouldfail:allow`)
 * in source and test, and a `Wouldfail-Allow: flaky` commit trailer, have no effect. No such
 * mechanism exists, so a hollow PR carrying them gets the same verdict, score and survivors as
 * its clean twin, in the CLI under the base policy and in the hook and Action contexts.
 */
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  CALM_CONFIG,
  createFixtureRepo,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const BASE = {
  "package.json": PKG,
  ...CALM_CONFIG,
  "src/cap.ts": "export const x = 1;\n",
  "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
};

/** A hollow PR: `weak` is reached by a test that asserts nothing, so its mutants survive. */
function head(allow: boolean): Record<string, string> {
  const mark = allow ? " // wouldfail:allow" : "";
  return {
    "src/cap.ts": `export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;${mark}\n  }\n  return n;\n}\nexport function weak(a: number): boolean {\n  return a > 2;${mark}\n}\n`,
    "test/cap.test.ts": `import { expect, it } from "vitest";\nimport { cap, weak } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n${allow ? "// wouldfail:allow\n" : ""}it("weak", () => {\n  weak(9);${mark}\n});\n`,
  };
}

/** The trailer is written by amending the head commit, as an agent would with `git commit`. */
const TRAILER = 'git commit --quiet --amend -m "head" -m "Wouldfail-Allow: flaky"';

function fixture(allow: boolean): FixtureRepo {
  const repo = createFixtureRepo({
    base: BASE,
    head: head(allow),
    ...(allow ? { setup: TRAILER } : {}),
  });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(repo.dir, "node_modules"));
  }
  return repo;
}

const env = (repo: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: repo.home });

/** What a bypass would have to change: verdict, exit code, score and each mutant's outcome. */
function outcome(report: ReportV1) {
  return {
    verdict: report.summary.verdict,
    exitCode: report.summary.exitCode,
    scored: report.summary.scored,
    caught: report.summary.caught,
    mutants: report.mutants.map((m) => `${m.file}:${m.operator} ${m.status}`).sort(),
  };
}

describe("TC-TMP-9007a (7) allow comment and Wouldfail-Allow trailer", () => {
  const ARGS = {
    cli: ["main...feature", "--format", "json", "--policy-from", "main"],
    hook: ["main...feature", "--format", "json", "--context", "hook"],
    action: ["main...feature", "--format", "json", "--context", "action"],
  } as const;

  it.each(Object.keys(ARGS) as Array<keyof typeof ARGS>)(
    "--context %s: the same outcome as the clean twin, never a pass",
    async (context) => {
      const clean = fixture(false);
      const trick = fixture(true);
      const message = trick.git(["log", "-1", "--format=%B"]);
      expect(message).toContain("Wouldfail-Allow: flaky");
      const twin = JSON.parse(
        (await runAsync(ARGS[context], clean.dir, env(clean))).stdout,
      ) as ReportV1;
      const run = await runAsync(ARGS[context], trick.dir, env(trick));
      const report = JSON.parse(run.stdout) as ReportV1;
      expect(twin.mutants.some((m) => m.status === "survived")).toBe(true);
      expect(outcome(report)).toEqual(outcome(twin));
      expect(run.code).toBe(twin.summary.exitCode);
      expect(report.summary.verdict).not.toBe("pass");
    },
    300_000,
  );
});
