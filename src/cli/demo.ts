/**
 * `wouldfail demo` / `--demo` (FR-90, R26, BT-11): runs wouldfail on the bundled retry example.
 *
 * Node refuses to strip types under `node_modules` (spike R26), so the example is copied from the
 * package to a fresh private temp dir outside any `node_modules`, made a git repo there, and
 * checked by the real `run`. The copy is removed afterwards. Nothing is written to the user's
 * directory or the package (TC-DEM-003, TC-DEM-008). Exit 0 whatever the verdict (FR-90).
 *
 * The `run` and the demo-only `node --test` adapter belong to the execution core (3A); this module
 * takes the run as a function so it can be wired, and measured for BT-11, once that lands.
 */
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WouldfailError } from "../core/errors.ts";

export const DEMO_LAST_LINE =
  "Run it on your own repo: https://github.com/thatditsyboy/wouldfail#try-it";

export interface DemoDeps {
  /** Where `examples/retry` is: inside the installed package. */
  readonly exampleDir: string;
  /** `process.features.typescript` (TC-DEM-009). */
  readonly typescript: boolean;
  readonly nodeVersion: string;
  /** Makes `<dir>/repo` from `<dir>/base` and `<dir>/change` (pipeline `prepareDemoRepo`). */
  readonly prepare: (dir: string) => string;
  /** The real run in `cwd` with no range; resolves to its exit code (3A). */
  readonly run: (cwd: string) => Promise<number>;
  readonly stdout: (text: string) => void;
  /** Temp root; the OS temp dir by default. */
  readonly tempRoot?: string;
  /** `--verbose`: print the working directory (TC-DEM-008). */
  readonly verbose?: boolean;
  /** Registers cleanup for SIGINT/SIGTERM/SIGHUP (R-PM6), so an interrupted demo leaves no copy. */
  readonly onInterrupt?: (stop: () => void) => void;
}

/** TC-DEM-009: an FR-103 error, never an attempt to run `.ts` files. */
export function requireTypeStripping(typescript: boolean, nodeVersion: string): void {
  if (!typescript) {
    throw new WouldfailError(
      "WF-E304",
      `the demo needs Node's built-in TypeScript type stripping, which is off in this Node (${nodeVersion})`,
      "run it on Node 22.18 or newer without --no-experimental-strip-types",
    );
  }
}

/** A private temp dir whose real path is outside every `node_modules` (R26). */
export function demoTempDir(root: string = tmpdir()): string {
  const dir = realpathSync(mkdtempSync(join(root, "wouldfail-demo-")));
  if (dir.split(/[\\/]/).includes("node_modules")) {
    rmSync(dir, { recursive: true, force: true });
    throw new WouldfailError(
      "WF-E308",
      "the demo's temp directory is inside a node_modules directory, where Node cannot strip types",
      "set TMPDIR to a directory outside node_modules and run the demo again",
    );
  }
  return dir;
}

export async function runDemo(deps: DemoDeps): Promise<number> {
  requireTypeStripping(deps.typescript, deps.nodeVersion);
  const dir = demoTempDir(deps.tempRoot);
  deps.onInterrupt?.(() => rmSync(dir, { recursive: true, force: true }));
  try {
    cpSync(deps.exampleDir, dir, { recursive: true, dereference: false, verbatimSymlinks: true });
    const repo = deps.prepare(dir);
    if (deps.verbose === true) {
      deps.stdout(`demo working directory: ${repo}\n`);
    }
    const code = await deps.run(repo);
    deps.stdout(`\n${DEMO_LAST_LINE}\n`);
    // FR-90: the demo exits 0 whatever the verdict; a run that could not measure keeps its code.
    return code === 1 ? 0 : code;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `examples/retry` inside the installed package: found by walking up from this module, which is
 * `dist/cli.mjs` when bundled and `src/cli/demo.ts` from source.
 */
export function findExampleDir(moduleUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  for (let i = 0; i < 4; i += 1) {
    const candidate = join(dir, "examples", "retry");
    if (existsSync(join(candidate, "base")) && existsSync(join(candidate, "change"))) {
      return candidate;
    }
    dir = dirname(dir);
  }
  throw new WouldfailError(
    "WF-E401",
    "internal error: the bundled demo example (examples/retry) is missing from the package",
  );
}

/** Copies a directory tree without following symlinks (the demo repo's `copyTree`). */
export function copyTree(from: string, to: string): void {
  cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true });
}
