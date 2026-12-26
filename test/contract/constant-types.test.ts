// MUT: `constant` mutants are type-safe in TS (06a TC-MUT-083; PLAN §3.6.2 G1, R3) and the
// catalogue is 9 classes everywhere it is published (TC-MUT-082). Every `constant` mutant of the
// operators fixture and of the fx-vitest-ts agent-pr branch is written as its own module and
// type-checked with `tsc --strict --noEmit` on TypeScript 5.9 and 7.0.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { OPERATOR_CLASSES } from "../../src/config/schema.ts";
import { validateConfig } from "../../src/config/validate.ts";
import { applyPatch, OPERATOR_PRIORITY } from "../../src/core/mutant-types.ts";
import { FINGERPRINT_PATTERN } from "../../src/mutate/fingerprint.ts";
import { planOf } from "../harness/mutants.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "wf-consttypes-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const OPERATORS_TS = `export function rows(attempt: number, ms: number, x: number, xs: number[], i0: number): number {
  if (attempt > 3) return 1;
  const s = Math.floor(ms / 1000);
  if (x === 0) return s;
  const part = xs.slice(0, 3);
  for (let i = 0; i < 10; i++) part.push(i);
  if (x > -1) return part.length;
  return 42 + i0;
}
`;

function constantModules(files: Record<string, string>, dir: string): number {
  mkdirSync(dir, { recursive: true });
  const plan = planOf({ files, config: { maxMutants: 1000, maxMutantsPerLine: 8 } });
  const constants = plan.mutants.filter((m) => m.operator === "constant" && m.duplicateOf === null);
  for (const m of constants) {
    const original = Buffer.from(files[m.file] ?? "", "utf8");
    writeFileSync(join(dir, `${m.id}.ts`), applyPatch(original, m.patch));
  }
  return constants.length;
}

function tsc(bin: string[], dir: string) {
  const files = readdirSync(dir).map((f) => join(dir, f));
  return spawnSync(
    process.execPath,
    [
      ...bin,
      "--strict",
      "--noEmit",
      "--target",
      "es2022",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      ...files,
    ],
    {
      encoding: "utf8",
      cwd: dir,
    },
  );
}

describe("constant mutants type-check", () => {
  it("TC-MUT-083 every constant mutant compiles under --strict on TS 5.9 and 7.0", () => {
    const corpus = join(ROOT, "bench/corpus/fixtures/fx-vitest-ts/agent-pr/src");
    const sources: Record<string, string> = { "src/operators.ts": OPERATORS_TS };
    for (const name of readdirSync(corpus)) {
      // Ground-truth markers are trailing comments; they do not change types.
      sources[`src/${name}`] = readFileSync(join(corpus, name), "utf8");
    }
    const dir = join(work, "mutants");
    const count = constantModules(sources, dir);
    expect(count).toBeGreaterThan(10);
    const ts7 = [join(ROOT, "node_modules/typescript/bin/tsc")];
    const ts59 = [join(ROOT, "node_modules/typescript59/bin/tsc")];
    for (const bin of [ts59, ts7]) {
      const result = tsc(bin, dir);
      expect(`${result.stdout}${result.stderr}`, bin.join(" ")).toBe("");
      expect(result.status).toBe(0);
    }
  }, 120_000);
});

describe("nine operator classes", () => {
  it("TC-MUT-082 the catalogue, config v1 and docs/operators.md list the same 9 classes", () => {
    expect([...OPERATOR_PRIORITY].sort()).toEqual([...OPERATOR_CLASSES].sort());
    expect(OPERATOR_PRIORITY).toHaveLength(9);
    const schema = JSON.parse(readFileSync(join(ROOT, "schema/config.v1.json"), "utf8")) as {
      properties: { operators: { properties: Record<string, { type: string; default: boolean }> } };
    };
    const ops = schema.properties.operators.properties;
    expect(Object.keys(ops).sort()).toEqual([...OPERATOR_CLASSES].sort());
    expect(ops["constant"]).toMatchObject({ type: "boolean", default: true });
    // Additive: a pre-amendment config (no `constant`) still validates.
    expect(() =>
      validateConfig(
        { operators: { boundary: true, delete: false }, maxMutants: 10 },
        "wouldfail.config.json",
      ),
    ).not.toThrow();
    const docs = readFileSync(join(ROOT, "docs/operators.md"), "utf8");
    const listed = [...docs.matchAll(/^\| (\d) \| `(\w+)` \|/gm)].map((m) => m[2]);
    expect(listed).toEqual([...OPERATOR_PRIORITY]);
    expect(FINGERPRINT_PATTERN.test("src/a.ts#constant#0123abcd")).toBe(true);
    expect(FINGERPRINT_PATTERN.test("src/a.ts#unknown#0123abcd")).toBe(false);
    // ph3 part: the committed report schema's `operator` enum is exactly the 9 classes.
    const report = JSON.parse(readFileSync(join(ROOT, "schema/report.v1.json"), "utf8"));
    const operator = report.properties.mutants.items.properties.operator;
    expect(operator).toEqual({ enum: [...OPERATOR_PRIORITY] });
    expect(operator.enum).toHaveLength(9);
    expect(operator.enum).toContain("constant");
    expect(execFileSync("git", ["ls-files", "schema"], { cwd: ROOT, encoding: "utf8" })).toContain(
      "config.v1.json",
    );
  });
});
