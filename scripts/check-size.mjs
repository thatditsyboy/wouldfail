// Quality gate Q9 (size part) / TC-REL-005: the bundle (dist/cli.mjs plus every lazily loaded
// chunk under dist/, review m3) <= 1.5 MB, unpacked tarball <= 3 MB.
// PLAN §5.3 Q9 sets 3 MB as the gate; 06d TC-REL-005 keeps 5 MB only as the outer hard limit.
// The unpacked size comes from `npm pack --dry-run`, so it counts exactly what ships (no sourcemap).
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { packDryRun } from "./check-deps.mjs";
import { finish, isMain, ROOT, readJson } from "./lib/common.mjs";

export const MAX_CLI_BYTES = 1_500_000;
export const MAX_UNPACKED_BYTES = 3_000_000;

/**
 * @param {{ cliBytes: number, unpackedBytes: number }} sizes
 * @returns {string[]}
 */
export function checkSizes({ cliBytes, unpackedBytes }) {
  const problems = [];
  if (cliBytes > MAX_CLI_BYTES) {
    problems.push(`the dist/ bundle (*.mjs) is ${cliBytes} bytes, budget is ${MAX_CLI_BYTES}`);
  }
  if (unpackedBytes > MAX_UNPACKED_BYTES) {
    problems.push(`unpacked tarball is ${unpackedBytes} bytes, budget is ${MAX_UNPACKED_BYTES}`);
  }
  return problems;
}

/**
 * Bytes of every `.mjs` file under `dir`, recursively (the entry and its chunks).
 * @param {string} dir
 * @returns {number}
 */
export function bundleBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += bundleBytes(full);
    } else if (entry.name.endsWith(".mjs")) {
      total += statSync(full).size;
    }
  }
  return total;
}

/** The entry stays tiny: `--version` and `--help` never parse the pipeline (Q9, R6, BT-12). */
export const MAX_ENTRY_BYTES = 8_000;
/** Source that must be reached only through a dynamic import, never from the entry itself. */
export const LAZY_ONLY = Object.freeze([
  "src/core/pipeline.ts",
  "src/cli/run-cli.ts",
  "src/tamper/",
  "src/lang/",
  "node_modules/",
]);

/**
 * Every output the entry loads before it runs: the entry and, transitively, the chunks it imports
 * with a static `import` statement. Dynamic imports stay lazy and are not followed (review DM1:
 * a static import shared with the dispatcher lands in a chunk, not in the entry's own inputs).
 * @param {import("esbuild").Metafile} metafile
 * @param {string} entry output path, e.g. `dist/cli.mjs`
 * @returns {string[]} output paths, the entry first
 */
export function staticClosure(metafile, entry) {
  const seen = [entry];
  for (let i = 0; i < seen.length; i++) {
    const output = metafile.outputs[seen[i] ?? ""];
    for (const imported of output?.imports ?? []) {
      if (
        imported.kind === "import-statement" &&
        !imported.external &&
        !seen.includes(imported.path)
      ) {
        seen.push(imported.path);
      }
    }
  }
  return seen;
}

/**
 * What `--version` parses: the entry and every chunk it imports statically. Problems for any
 * lazy-only source in that set, or a set over the byte budget (Q9 startup, review DM1).
 * @param {import("esbuild").Metafile} metafile
 * @param {string} [entryPath]
 * @returns {string[]}
 */
export function checkEntry(metafile, entryPath = "dist/cli.mjs") {
  if (metafile.outputs[entryPath] === undefined) {
    return [`build/meta.json has no ${entryPath} output`];
  }
  const problems = [];
  let bytes = 0;
  for (const path of staticClosure(metafile, entryPath)) {
    const output = metafile.outputs[path];
    bytes += output?.bytes ?? 0;
    for (const input of Object.keys(output?.inputs ?? {})) {
      const lazy = LAZY_ONLY.find((p) => input === p || input.startsWith(p));
      if (lazy !== undefined) {
        const via = path === entryPath ? "" : ` (through ${path}, imported statically)`;
        problems.push(
          `${entryPath} loads ${input}${via}; load it with a dynamic import (Q9 startup)`,
        );
      }
    }
  }
  if (bytes > MAX_ENTRY_BYTES) {
    problems.push(
      `${entryPath} and its static imports are ${bytes} bytes, budget is ${MAX_ENTRY_BYTES} (Q9 startup)`,
    );
  }
  return problems;
}

/** TC-HK-045, P8-2: what a no-op or cached Stop may load, `dist/hook.mjs` and its static chunks. */
export const MAX_HOOK_STATIC_BYTES = 200_000;
/** Engine source the hook reaches only through its dynamic engine import (PLAN §3.6.3). */
export const HOOK_LAZY_ONLY = Object.freeze([
  "src/core/pipeline.ts",
  "src/core/execute.ts",
  "src/cli/",
  "src/tamper/",
  "src/lang/",
  "src/mutate/",
  "src/runners/",
  // The agent reporter renders a block reason only after the engine ran (P8-W8).
  "src/report/",
  "node_modules/@babel/",
]);

/**
 * PLAN §3.6.26: the hook entry and every chunk it imports statically. Problems for any engine
 * source among their inputs, or a static closure over MAX_HOOK_STATIC_BYTES.
 * @param {import("esbuild").Metafile} metafile
 * @returns {string[]}
 */
export function checkHookEntry(metafile) {
  const outputs = metafile.outputs;
  if (outputs["dist/hook.mjs"] === undefined) {
    return ["build/meta.json has no dist/hook.mjs output"];
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} file */
  const walk = (file) => {
    const output = outputs[file];
    if (seen.has(file) || output === undefined) {
      return;
    }
    seen.add(file);
    for (const imported of output.imports) {
      if (imported.kind === "import-statement" && imported.external !== true) {
        walk(imported.path);
      }
    }
  };
  walk("dist/hook.mjs");
  const problems = [];
  let bytes = 0;
  for (const file of [...seen].sort()) {
    const output = /** @type {import("esbuild").Metafile["outputs"][string]} */ (outputs[file]);
    bytes += output.bytes;
    for (const input of Object.keys(output.inputs)) {
      if (HOOK_LAZY_ONLY.some((p) => input === p || input.startsWith(p))) {
        problems.push(
          `dist/hook.mjs loads ${input} statically (via ${file}); the hook reaches the engine only through its dynamic import (TC-HK-045)`,
        );
      }
    }
  }
  if (bytes > MAX_HOOK_STATIC_BYTES) {
    problems.push(
      `dist/hook.mjs and its static chunks are ${bytes} bytes, budget is ${MAX_HOOK_STATIC_BYTES} (TC-HK-045)`,
    );
  }
  return problems;
}

function main() {
  const cli = join(ROOT, "dist", "cli.mjs");
  if (!existsSync(cli)) {
    return finish("check-size", ["dist/cli.mjs is missing; run `npm run build` first"]);
  }
  const cliBytes = bundleBytes(join(ROOT, "dist"));
  const packed = packDryRun();
  const meta = join(ROOT, "build", "meta.json");
  const metafile = existsSync(meta)
    ? /** @type {import("esbuild").Metafile} */ (readJson(meta))
    : null;
  const entry =
    metafile === null
      ? ["build/meta.json is missing; run `npm run build` first"]
      : [...checkEntry(metafile), ...checkHookEntry(metafile)];
  const problems = [...checkSizes({ cliBytes, unpackedBytes: packed.unpackedSize }), ...entry];
  return finish("check-size", problems, [
    `dist/**/*.mjs ${cliBytes} / ${MAX_CLI_BYTES} bytes`,
    `tarball ${packed.size} bytes packed, ${packed.unpackedSize} / ${MAX_UNPACKED_BYTES} unpacked`,
  ]);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
