/**
 * PE-55 with WF-W220 (TC-EXE-067): WF-W220 says a change got no text canary at all, so it must
 * never appear when one was possible. Here only src/a can carry the text canary (two of its
 * breaks), and src/b has 28 breaks the text canary cannot edit (comparisons between two
 * property reads, PE-52). With the pool's 6 partners drawn uniformly (canary-lists 031ad681), a
 * run drew none from src/a with odds C(28,6)/C(30,6), about 63%: no text canary, and WF-W220
 * claimed none was possible.
 * Carrier-first (PE-55, 125acbf2) draws one partner from src/a in every run.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { textCanaryNotices } from "../../src/core/check.ts";
import { createLogger, silentLogger } from "../../src/core/log.ts";
import { runEngine, seededRandom } from "../harness/execute.ts";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DEPS = join(ROOT, "test", ".deps", "vitest@4.1.12");
const repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
});

const N = 28;
const B_BASE = `export interface P { w: number }\nexport interface L { lo: number }\n${Array.from(
  { length: N },
  (_, i) => `export const f${i} = (p: P, l: L): boolean => p.w > l.lo;\n`,
).join("")}`;
const B_HEAD = B_BASE.replaceAll("p.w > l.lo", "p.w >= l.lo");
const A_BASE = "export function over(a: number, b: number): boolean {\n  return a > b;\n}\n";
const names = Array.from({ length: N }, (_, i) => `f${i}`).join(", ");
const B_TEST = `import { expect, it } from "vitest";\nimport { ${names} } from "../src/b.ts";\nit("b", () => {\n${Array.from(
  { length: N },
  (_, i) =>
    `  expect(f${i}({ w: 1 }, { lo: 1 })).toBe(true);\n  expect(f${i}({ w: 0 }, { lo: 1 })).toBe(false);\n`,
).join("")}});\n`;
const A_TEST =
  'import { expect, it } from "vitest";\nimport { over } from "../src/a.ts";\nit("over", () => {\n  expect(over(3, 2)).toBe(true);\n  expect(over(2, 2)).toBe(true);\n  expect(over(1, 2)).toBe(false);\n});\n';

/** Under CI a missing install is a failure by name, never a skip (C13). */
const SKIP = !existsSync(DEPS) && process.env["CI"] === undefined;
/** `WOULDFAIL_TEST_W220_SEEDS=n` runs n seeds (to measure the old code); three by default. */
const SEEDS = Array.from(
  { length: Number(process.env["WOULDFAIL_TEST_W220_SEEDS"] ?? "3") },
  (_, i) => `pe55-w220-${i}`,
);

describe("WF-W220 never appears when a text canary was possible (PE-55)", () => {
  it.skipIf(SKIP)(
    `vitest, one file of two can carry it: a text canary in every run, no WF-W220 (seeds ${SEEDS.join(", ")})`,
    async () => {
      if (!existsSync(DEPS)) {
        throw new Error("CI needs test/.deps/vitest@4.1.12");
      }
      for (const seed of SEEDS) {
        const repo = createFixtureRepo({
          base: {
            "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
            "wouldfail.config.json": '{ "minTimeout": 30 }\n',
            "src/a.ts": A_BASE,
            "src/b.ts": B_BASE,
            "test/a.test.ts": A_TEST,
            "test/b.test.ts": B_TEST,
          },
          head: { "src/a.ts": A_BASE.replace("a > b", "a >= b"), "src/b.ts": B_HEAD },
        });
        repos.push(repo);
        linkDeps(repo, "vitest@4.1.12");
        const events: string[] = [];
        const logger = createLogger({
          verbosity: "debug",
          format: "json",
          write: (t) => events.push(t),
          clock: { now: () => Date.now(), monotonic: () => performance.now() },
        });
        const run = await runEngine(repo.dir, {
          range: "main...feature",
          logger,
          random: seededRandom(seed),
        });
        const notices = textCanaryNotices(run, silentLogger());
        const text = events.filter((e) => e.includes('"canary-text"')).length;
        const said = `${seed}: ${JSON.stringify({
          error: run.summary.error?.message ?? null,
          placed: run.summary.textCanaries,
          textRuns: text,
          mutants: run.change.plan.mutants.length,
          notices,
        })}`;
        process.stdout.write(`w220-cell ${said}\n`);
        expect(run.summary.error, said).toBeNull();
        // The fixture still means something: src/b takes no text edit.
        expect(
          events.some((e) => e.includes("text-canary-uncovered") && e.includes("src/b.ts")),
          said,
        ).toBe(true);
        expect(run.summary.textCanaries, said).toBeGreaterThan(0);
        expect(notices, said).toEqual([]);
      }
    },
    900_000,
  );
});
