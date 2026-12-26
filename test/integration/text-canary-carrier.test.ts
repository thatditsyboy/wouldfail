/**
 * PE-50 (TC-EXE-057, text cells): the text canary takes its argv, test list and timeout only from
 * a mutant whose own file got a text edit. Before the fix it drew from every planned mutant, so
 * when the draw fell on a mutant in a file it could not edit (here src/b, whose comparisons are all
 * between two property reads: no mirror, `(0, x)` or self-ternary fits them, PE-52), that mutant's
 * tests loaded no edited file and an honest run ended in WF-E312
 * ("text canary: not-loaded"). The seeds are fixed so the old draw falls on src/b: with the pick
 * fix reverted on trial11's tree 6d33dae8 (pick + mirror + ternary), both cells end in WF-E312
 * not-loaded. The 500-draw unit test covers the draw itself.
 * `WOULDFAIL_TEST_CANARY_SEED` overrides the seed (to look for red ones).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/core/log.ts";
import { runEngine, seededRandom } from "../harness/execute.ts";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
});

/**
 * src/b: three changed comparisons, each between two property reads. Either side may run a getter,
 * so the mirror never swaps them, and no plain name sits in a value slot: the text canary can put
 * no edit in this file on any runner (PE-52, bf8e78cb), and src/b stays a non-carrier.
 */
const B_TS =
  "export interface P { w: number; c: string }\nexport interface L { lo: number; hi: number; bad: string }\nexport function canShip(p: P, l: L): boolean {\n  return (\n    p.w > l.lo &&\n    p.w <= l.hi &&\n    p.c !== l.bad\n  );\n}\n";
const B_JS =
  "function canShip(p, l) {\n  return (\n    p.w > l.lo &&\n    p.w <= l.hi &&\n    p.c !== l.bad\n  );\n}\nmodule.exports = { canShip };\n";
const headB = (b: string) =>
  b.replace("p.w > l.lo", "p.w >= l.lo").replace("p.w <= l.hi", "p.w < l.hi");
const A_TS = "export function over(a: number, b: number): boolean {\n  return a > b;\n}\n";
const A_JS = "function over(a, b) {\n  return a > b;\n}\nmodule.exports = { over };\n";

function fixture(runner: "vitest" | "jest"): FixtureRepo {
  const ts = runner === "vitest";
  const ext = ts ? "ts" : "js";
  const vit = ts ? 'import { expect, it } from "vitest";\n' : "";
  const imp = (names: string, file: string) =>
    ts
      ? `import { ${names} } from "../src/${file}.ts";`
      : `const { ${names} } = require("../src/${file}.js");`;
  const aTest = `${vit}${imp("over", "a")}\nit("over", () => {\n  expect(over(3, 2)).toBe(true);\n  expect(over(2, 2)).toBe(true);\n  expect(over(1, 2)).toBe(false);\n});\n`;
  const L = '{ lo: 1, hi: 40, bad: "YY" }';
  const bTest = `${vit}${imp("canShip", "b")}\nconst L = ${L};\nit("b", () => {\n  expect(canShip({ w: 1, c: "A" }, L)).toBe(true);\n  expect(canShip({ w: 0, c: "A" }, L)).toBe(false);\n  expect(canShip({ w: 39, c: "A" }, L)).toBe(true);\n  expect(canShip({ w: 40, c: "A" }, L)).toBe(false);\n  expect(canShip({ w: 5, c: "YY" }, L)).toBe(false);\n});\n`;
  const a = ts ? A_TS : A_JS;
  const b = ts ? B_TS : B_JS;
  const repo = createFixtureRepo({
    base: {
      "package.json": JSON.stringify(
        ts
          ? { type: "module", devDependencies: { vitest: "*" } }
          : { devDependencies: { jest: "*" } },
      ),
      "wouldfail.config.json": '{ "minTimeout": 30 }\n',
      [`src/a.${ext}`]: a,
      [`src/b.${ext}`]: b,
      [`test/a.test.${ext}`]: aTest,
      [`test/b.test.${ext}`]: bTest,
    },
    head: {
      [`src/a.${ext}`]: a.replace("return a > b;", "return a >= b;"),
      [`src/b.${ext}`]: headB(b),
    },
  });
  repos.push(repo);
  linkDeps(repo, ts ? "vitest@4.1.12" : "jest@29.7.0");
  return repo;
}

const CELLS = [
  ["vitest", "vitest@4.1.12", process.env["WOULDFAIL_TEST_CANARY_SEED"] ?? "main-3fd-2"],
  ["jest", "jest@29.7.0", process.env["WOULDFAIL_TEST_CANARY_SEED"] ?? "pe50-jest-0"],
] as const;

describe("PE-50: an honest run is never not-loaded because of the text canary's draw", () => {
  for (const [runner, deps, seed] of CELLS) {
    const path = join(ROOT, "test", ".deps", deps);
    it.skipIf(!existsSync(path) && process.env["CI"] === undefined)(
      `${runner}, seed ${seed}: no WF-E312, every canary passes`,
      async () => {
        // Under CI a missing install is a failure by name, never a skip (C13).
        if (!existsSync(path)) {
          throw new Error(`CI needs test/.deps/${deps}`);
        }
        const repo = fixture(runner);
        const events: string[] = [];
        const logger = createLogger({
          verbosity: "debug",
          format: "json",
          write: (t) => events.push(t),
          clock: { now: () => Date.now(), monotonic: () => performance.now() },
        });
        const { summary } = await runEngine(repo.dir, {
          range: "main...feature",
          logger,
          random: seededRandom(seed),
        });
        const text = events
          .filter((e) => e.includes('"canary-text"'))
          .map((e) => JSON.parse(e) as { file: string; passed: boolean; reason: string | null });
        const said = JSON.stringify({ error: summary.error?.message ?? null, text });
        expect(summary.error, said).toBeNull();
        expect(summary.canaries.passed, said).toBe(summary.canaries.count);
        // The text canary ran, in the file it could edit, and src/b is named as not covered (PE-51).
        expect(text.length, said).toBeGreaterThan(0);
        expect(
          text.every((t) => /src\/a\.(ts|js)$/.test(t.file) && t.passed),
          said,
        ).toBe(true);
        expect(
          events.some((e) => e.includes("text-canary-uncovered") && /src\/b\./.test(e)),
          said,
        ).toBe(true);
      },
      300_000,
    );
  }
});
