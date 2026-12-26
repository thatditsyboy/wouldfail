// Q9 startup (R6, BT-12): the bundle entry answers `--version` and `--help` without the pipeline,
// the tamper engine or any language front end, which load through dynamic imports.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { bundleOptions } from "../../../scripts/build.mjs";
import {
  checkEntry,
  checkHookEntry,
  MAX_ENTRY_BYTES,
  MAX_HOOK_STATIC_BYTES,
} from "../../../scripts/check-size.mjs";

const meta = (inputs: Record<string, number>, bytes = 1500) =>
  ({
    inputs: {},
    outputs: {
      "dist/cli.mjs": {
        bytes,
        inputs: Object.fromEntries(
          Object.entries(inputs).map(([k, v]) => [k, { bytesInOutput: v }]),
        ),
        imports: [],
        exports: [],
      },
    },
  }) as never;

describe("checkEntry", () => {
  it("passes a small entry with version and main only", () => {
    expect(checkEntry(meta({ "src/cli/main.ts": 900, "src/core/version.ts": 100 }))).toEqual([]);
  });

  it("names lazy-only sources found in the entry", () => {
    const problems = checkEntry(
      meta({ "src/tamper/engine.ts": 1, "src/lang/js/facts.ts": 1, "src/core/pipeline.ts": 1 }),
    );
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("src/tamper/engine.ts");
  });

  it("enforces the byte budget and needs the entry output", () => {
    expect(checkEntry(meta({}, MAX_ENTRY_BYTES + 1))[0]).toContain("budget");
    expect(checkEntry({ inputs: {}, outputs: {} } as never)).toEqual([
      "build/meta.json has no dist/cli.mjs output",
    ]);
  });

  it("review DM1: follows static imports into chunks, not dynamic ones", () => {
    const out = (inputs: string[], imports: Array<{ path: string; kind: string }>) => ({
      bytes: 500,
      inputs: Object.fromEntries(inputs.map((i) => [i, { bytesInOutput: 1 }])),
      imports,
      exports: [],
    });
    const metafile = {
      inputs: {},
      outputs: {
        "dist/cli.mjs": out(
          ["src/cli/main.ts"],
          [
            { path: "dist/chunks/shared.mjs", kind: "import-statement" },
            { path: "dist/chunks/run-cli.mjs", kind: "dynamic-import" },
          ],
        ),
        "dist/chunks/shared.mjs": out(["src/core/pipeline.ts"], []),
        "dist/chunks/run-cli.mjs": out(["src/cli/run-cli.ts", "src/tamper/engine.ts"], []),
      },
    } as never;
    const problems = checkEntry(metafile);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("src/core/pipeline.ts (through dist/chunks/shared.mjs");
  });
});

describe("checkEntry on real builds (review DM1)", () => {
  const ROOT = resolve(import.meta.dirname, "../../..");

  async function buildEntry(source: string | null) {
    const dir = mkdtempSync(join(tmpdir(), "wf-entry-"));
    try {
      const entry = join(dir, "entry.ts");
      const main = join(ROOT, "src/cli/main.ts");
      writeFileSync(entry, source ?? `import ${JSON.stringify(main)};\n`);
      const result = await build(
        bundleOptions({
          entryPoints: { cli: source === null ? main : entry },
          outdir: join(dir, "dist"),
          version: "0.0.0",
        }),
      );
      const metafile = result.metafile;
      if (metafile === undefined) {
        throw new Error("esbuild gave no metafile");
      }
      const key = Object.keys(metafile.outputs).find((k) => k.endsWith("dist/cli.mjs")) ?? "";
      return checkEntry(metafile, key);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("the shipped entry passes", async () => {
    expect(await buildEntry(null)).toEqual([]);
  }, 120_000);

  it("a static pipeline import next to the entry fails", async () => {
    const main = join(ROOT, "src/cli/main.ts");
    const pipeline = join(ROOT, "src/core/pipeline.ts");
    const problems = await buildEntry(
      `import { spawnSyncPort } from ${JSON.stringify(pipeline)};\nif (process.env["X"]) console.log(spawnSyncPort);\nawait import(${JSON.stringify(main)});\n`,
    );
    expect(problems.some((p) => p.includes("src/core/pipeline.ts"))).toBe(true);
  }, 120_000);
});

describe("checkHookEntry (PLAN §3.6.26, TC-HK-045)", () => {
  const output = (bytes: number, inputs: string[], imports: [string, string][] = []) => ({
    bytes,
    inputs: Object.fromEntries(inputs.map((k) => [k, { bytesInOutput: 1 }])),
    imports: imports.map(([path, kind]) => ({ path, kind })),
    exports: [],
  });
  const metafile = (outputs: Record<string, unknown>) => ({ inputs: {}, outputs }) as never;

  it("passes a hook entry whose static chunks hold no engine source", () => {
    const meta = metafile({
      "dist/hook.mjs": output(
        30_000,
        ["src/hook/main.ts"],
        [
          ["dist/chunks/a.mjs", "import-statement"],
          ["dist/chunks/engine.mjs", "dynamic-import"],
        ],
      ),
      "dist/chunks/a.mjs": output(40_000, ["src/core/hook-scope.ts"]),
      "dist/chunks/engine.mjs": output(900_000, ["src/core/pipeline.ts", "src/tamper/engine.ts"]),
    });
    expect(checkHookEntry(meta)).toEqual([]);
  });

  it("names engine source reached statically and a static closure over budget", () => {
    const meta = metafile({
      "dist/hook.mjs": output(
        MAX_HOOK_STATIC_BYTES,
        ["src/hook/main.ts"],
        [["dist/chunks/a.mjs", "import-statement"]],
      ),
      "dist/chunks/a.mjs": output(10, ["src/core/pipeline.ts", "src/cli/run-cli.ts"]),
    });
    const problems = checkHookEntry(meta);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("src/core/pipeline.ts");
    expect(problems[2]).toContain(`budget is ${MAX_HOOK_STATIC_BYTES}`);
    expect(checkHookEntry(metafile({}))).toEqual(["build/meta.json has no dist/hook.mjs output"]);
  });
});
