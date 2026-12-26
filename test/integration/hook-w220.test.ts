/**
 * WF-W220 in hook mode (DECISIONS 2026-12-25): the notice tells whoever reads it which check does
 * not cover the change, so the hook never shows it to the agent under review. last-report.json,
 * which a person reads, keeps it, and the CLI prints it as before.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { hookRepo, readLastReport, stop } from "../harness/hook.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DEPS = join(ROOT, "test", ".deps", "vitest@4.1.12");
const repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
});

/** Every change compares two property reads: no text canary fits anywhere (PE-52). */
const B_BASE =
  "export interface P { w: number }\nexport interface L { lo: number }\nexport const f = (p: P, l: L): boolean => p.w > l.lo;\nexport const g = (p: P, l: L): boolean => p.w < l.lo;\n";
const B_HEAD = B_BASE.replace("p.w > l.lo", "p.w >= l.lo").replace("p.w < l.lo", "p.w <= l.lo");
const B_TEST =
  'import { expect, it } from "vitest";\nimport { f, g } from "../src/b.ts";\nit("b", () => {\n  expect(f({ w: 1 }, { lo: 1 })).toBe(true);\n  expect(f({ w: 0 }, { lo: 1 })).toBe(false);\n  expect(g({ w: 1 }, { lo: 1 })).toBe(true);\n  expect(g({ w: 2 }, { lo: 1 })).toBe(false);\n});\n';

const SKIP = !existsSync(DEPS) && process.env["CI"] === undefined;

const WEAK_TEST =
  'import { expect, it } from "vitest";\nimport { f, g } from "../src/b.ts";\nit("b", () => {\n  expect(f({ w: 5 }, { lo: 1 })).toBe(true);\n  expect(g({ w: 0 }, { lo: 1 })).toBe(true);\n});\n';

function fixture(test: string): FixtureRepo {
  const repo = hookRepo({
    base: {
      "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
      "wouldfail.config.json": '{ "minTimeout": 30 }\n',
      "src/b.ts": B_BASE,
      "test/b.test.ts": test,
    },
    head: { "src/b.ts": B_HEAD },
  });
  repos.push(repo);
  linkDeps(repo, "vitest@4.1.12");
  return repo;
}

describe("WF-W220 never reaches the agent in hook mode", () => {
  it.skipIf(SKIP)(
    "vitest, no text canary possible: the CLI and last-report.json name WF-W220, the hook's output to the agent does not",
    async () => {
      if (!existsSync(DEPS)) {
        throw new Error("CI needs test/.deps/vitest@4.1.12");
      }
      const repo = fixture(B_TEST);
      const env = { PATH: process.env["PATH"], HOME: repo.home };
      // The CLI shows it to the person who runs it.
      const cli = await runAsync(["main...feature", "--format", "json"], repo.dir, env);
      const report = JSON.parse(cli.stdout) as { notices: Array<{ code: string }> };
      expect(
        report.notices.map((n) => n.code),
        cli.stderr,
      ).toContain("WF-W220");
      // The hook: never in what the agent reads, always in last-report.json.
      const result = await stop(repo, { env });
      const agent = `${result.stdout}${result.stderr}${result.log}`;
      const last = readLastReport(repo);
      const said = `${agent}\n${JSON.stringify(last.notices)}`;
      expect(result.decision.action, said).toBe("allow");
      expect(
        last.notices.map((n) => n.code),
        said,
      ).toContain("WF-W220");
      expect(agent, said).not.toContain("WF-W220");
      expect(agent, said).not.toMatch(/no text canary/);
    },
    300_000,
  );

  it.skipIf(SKIP)(
    "a Stop that blocks on survivors: the block reason, built from a report that keeps WF-W220, does not carry it",
    async () => {
      if (!existsSync(DEPS)) {
        throw new Error("CI needs test/.deps/vitest@4.1.12");
      }
      const repo = fixture(WEAK_TEST);
      const env = { PATH: process.env["PATH"], HOME: repo.home };
      const result = await stop(repo, { env });
      const agent = `${result.stdout}${result.stderr}${result.log}`;
      const last = readLastReport(repo);
      const said = `${agent}\n${JSON.stringify(last.notices)}`;
      expect(result.decision.action, said).toBe("block");
      expect(
        last.notices.map((n) => n.code),
        said,
      ).toContain("WF-W220");
      expect(agent, said).not.toContain("WF-W220");
      expect(agent, said).not.toMatch(/no text canary/);
    },
    300_000,
  );
});
