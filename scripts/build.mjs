// Builds dist/cli.mjs and dist/hook.mjs with esbuild (ADR-10): an ESM bundle, target node22.18,
// whitespace-minified only (SZ-1: identifiers and syntax are kept, so function names and stack
// traces stay readable; test and release builds are the same bytes), no sourcemap, linked legal
// comments (M-22). Third-party code (Babel parser, picomatch, smol-toml)
// is bundled from devDependencies; `dependencies` stays empty (Q2). Code reached only through a
// dynamic import() (the Babel-based JS front end) goes to dist/chunks/ and loads on first use, so
// `--version` and runs without JS/TS sources never parse it (Q9). The metafile lands in
// build/meta.json for scripts/check-deps.mjs and scripts/gen-notices.mjs.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { finish, isMain, ROOT, readJson } from "./lib/common.mjs";

export const DIST_DIR = join(ROOT, "dist");
export const META_PATH = join(ROOT, "build", "meta.json");

/** Outside dist/, so the npm tarball and the Q9 size budget never include the action bundle. */
export const ACTION_DIR = join(ROOT, "build", "action");

/**
 * The wouldfail-action release this build's `init` pins (REL-12): `{ sha, version }`, or null in a
 * development build. The release workflow sets WOULDFAIL_ACTION_SHA to the action repo's release
 * commit for this version (a 40-hex SHA); nothing else may set it.
 * @param {string} version
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {{ sha: string, version: string } | null}
 */
export function actionPin(version, env = process.env) {
  const sha = env["WOULDFAIL_ACTION_SHA"];
  if (sha === undefined || sha === "") {
    // P9-R2: a release build (WOULDFAIL_RELEASE=1, set only by release.yml) fails instead of
    // shipping an `init` that pins no released action.
    if (env["WOULDFAIL_RELEASE"] === "1") {
      throw new Error("a release build needs WOULDFAIL_ACTION_SHA (P7-12, P9-R2)");
    }
    return null;
  }
  if (!/^[0-9a-f]{40}$/.test(sha) || /^0+$/.test(sha)) {
    throw new Error("WOULDFAIL_ACTION_SHA must be a 40-hex commit SHA other than all zeros");
  }
  return { sha, version };
}

/** @type {import("esbuild").Plugin} */
const releaseFaults = {
  name: "release-test-faults",
  setup(b) {
    b.onResolve({ filter: /(^|\/)test-faults\.ts$/ }, (args) => ({
      path: join(args.resolveDir, args.path.replace(/test-faults\.ts$/, "test-faults.release.ts")),
    }));
  },
};

/**
 * Options shared by the release build and by tests that bundle probe entries.
 * @param {{ entryPoints: Record<string, string>, outdir: string, version: string, pin?: { sha: string, version: string } | null, testFaults?: boolean }} input
 * @returns {import("esbuild").BuildOptions}
 */
export function bundleOptions({ entryPoints, outdir, version, pin = null, testFaults = false }) {
  return {
    entryPoints,
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.18",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    // SZ-1 (PLAN §3.6.32): whitespace only, for the Q9 size budget; no sourcemap.
    minifyWhitespace: true,
    minifyIdentifiers: false,
    minifySyntax: false,
    sourcemap: false,
    legalComments: "linked",
    metafile: true,
    logLevel: "warning",
    absWorkingDir: ROOT,
    define: {
      __WOULDFAIL_VERSION__: JSON.stringify(version),
      __WOULDFAIL_ACTION_PIN__: JSON.stringify(pin),
      // Review m5: WOULDFAIL_TEST_FAULT is honoured only in test builds, never in a release.
      __WOULDFAIL_TEST_FAULTS__: JSON.stringify(testFaults === true),
    },
    // Review m-F3: a release bundle gets the inert stand-in for the test-fault module, so the
    // fault names and the helper marker are not shipped at all.
    plugins: testFaults === true ? [] : [releaseFaults],
    // CommonJS dependencies (picomatch) may call require() on node builtins; ESM output needs a real
    // require for that.
    banner: {
      // P8-W7: from the first line, SIGUSR1 must not open the inspector in wouldfail itself (a
      // test could otherwise attach to its ancestor and change the results). The banner lands in
      // every chunk, so only the first one adds the listener.
      js: 'process.listenerCount("SIGUSR1") === 0 && process.on("SIGUSR1", () => {});\nimport { createRequire as __wfCreateRequire } from "node:module";\nconst require = __wfCreateRequire(import.meta.url);',
    },
  };
}

/**
 * The GitHub Action bundle (ADR-09, W-38): one self-contained ESM file, no chunks, so every module
 * is in the one file Node reads at startup and nothing is loaded from disk after the first child
 * spawns (TC-ACT-041). The release copies it to the action repo as dist/index.mjs.
 * @param {string} version
 * @param {string} [outdir]
 * @returns {Promise<import("esbuild").Metafile>}
 */
export async function buildAction(version, outdir = ACTION_DIR) {
  const options = bundleOptions({ entryPoints: { index: "src/action/main.ts" }, outdir, version });
  const { chunkNames: _unused, ...single } = options;
  const result = await build({ ...single, splitting: false });
  if (result.metafile === undefined) {
    throw new Error("esbuild returned no metafile");
  }
  return result.metafile;
}

/**
 * The npm bundle's entries: the CLI, and the hook (PLAN §3.6.3) that bin/wouldfail.cjs imports for
 * `wouldfail hook`, so a no-op or cached Stop never parses the engine. Shared code goes to chunks.
 */
export const CLI_ENTRIES = Object.freeze({ cli: "src/cli/main.ts", hook: "src/hook/main.ts" });

/** @returns {Promise<import("esbuild").Metafile>} */
export async function buildCli() {
  const pkg = /** @type {{ version: string }} */ (readJson(join(ROOT, "package.json")));
  rmSync(DIST_DIR, { recursive: true, force: true });
  const result = await build(
    bundleOptions({
      entryPoints: CLI_ENTRIES,
      outdir: DIST_DIR,
      version: pkg.version,
      pin: actionPin(pkg.version),
    }),
  );
  if (result.metafile === undefined) {
    throw new Error("esbuild returned no metafile");
  }
  mkdirSync(join(ROOT, "build"), { recursive: true });
  writeFileSync(META_PATH, `${JSON.stringify(result.metafile, null, 2)}\n`);
  writeFileSync(
    join(ROOT, "build", "action-meta.json"),
    `${JSON.stringify(await buildAction(pkg.version), null, 2)}\n`,
  );
  return result.metafile;
}

if (isMain(import.meta.url)) {
  const metafile = await buildCli();
  const outputs = Object.entries(metafile.outputs).map(
    ([path, output]) => `${path} ${output.bytes} bytes`,
  );
  process.exitCode = finish("build", [], outputs);
}
