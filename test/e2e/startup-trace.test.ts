/**
 * Q9 startup (review em1): what `--version` and `--help` really load. `check-size` reads the
 * build's static import graph, which cannot see an unconditional top-level `await import()` in
 * the entry. Here the real bundle runs under a `module.registerHooks` load hook and the files it
 * loads must be exactly the entry's static closure (plus the help chunk's for `--help`).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type Metafile } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions } from "../../scripts/build.mjs";
import { staticClosure } from "../../scripts/check-size.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
let dir = "";
let metafile: Metafile;
let entryKey = "";

const HOOK = `import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
registerHooks({
  load(url, context, next) {
    if (url.startsWith("file:")) appendFileSync(process.env.WF_TRACE, url + "\\n");
    return next(url, context);
  },
});
`;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "wf-trace-")));
  writeFileSync(join(dir, "hook.mjs"), HOOK);
  const result = await build(
    bundleOptions({
      entryPoints: { cli: "src/cli/main.ts" },
      outdir: join(dir, "dist"),
      version: "0.0.0",
    }),
  );
  if (result.metafile === undefined) {
    throw new Error("esbuild gave no metafile");
  }
  metafile = result.metafile;
  entryKey = Object.keys(metafile.outputs).find((k) => k.endsWith("dist/cli.mjs")) ?? "";
}, 120_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The bundle files (absolute paths) the CLI loads for `args`. */
function loaded(args: readonly string[]): string[] {
  const trace = join(dir, `trace-${args.join("_")}.txt`);
  writeFileSync(trace, "");
  const out = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(join(dir, "hook.mjs")).href, join(dir, "dist", "cli.mjs"), ...args],
    { encoding: "utf8", env: { PATH: process.env["PATH"], WF_TRACE: trace } },
  );
  expect(out.status, out.stderr).toBe(0);
  const dist = join(dir, "dist");
  return [
    ...new Set(
      readFileSync(trace, "utf8")
        .split("\n")
        .filter((u) => u.startsWith("file:"))
        .map((u) => realpathSync(fileURLToPath(u)))
        .filter((p) => p.startsWith(dist)),
    ),
  ].sort();
}

const absolute = (keys: readonly string[]) =>
  keys.map((k) => realpathSync(resolve(ROOT, k))).sort();

/** The chunk a dynamic `import()` of `source` loads first (its `entryPoint` in the metafile). */
function outputOf(source: string): string {
  const key = Object.entries(metafile.outputs).find(
    ([k, o]) => k.endsWith(".mjs") && o.entryPoint === source,
  )?.[0];
  if (key === undefined) {
    throw new Error(`no output is the entry point for ${source}`);
  }
  return key;
}

describe("Q9 startup trace (review em1)", () => {
  it("--version and -v load exactly the entry's static closure", () => {
    const expected = absolute(staticClosure(metafile, entryKey));
    expect(expected.length).toBeLessThanOrEqual(4);
    expect(loaded(["--version"])).toEqual(expected);
    expect(loaded(["-v"])).toEqual(expected);
  }, 60_000);

  it("--help and -h add only the help chunk and what it imports statically", () => {
    const help = outputOf("src/cli/help.ts");
    const expected = absolute([
      ...new Set([...staticClosure(metafile, entryKey), ...staticClosure(metafile, help)]),
    ]);
    const files = loaded(["--help"]);
    expect(files).toEqual(expected);
    expect(loaded(["-h"])).toEqual(expected);
    for (const lazy of ["src/core/pipeline.ts", "src/cli/run-cli.ts"]) {
      expect(files, lazy).not.toContain(realpathSync(resolve(ROOT, outputOf(lazy))));
    }
  }, 60_000);
});
