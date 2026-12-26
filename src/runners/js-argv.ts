/**
 * vitest and jest command lines (02 §2.6, §2.7, TC-SEL-016, premortem M6, no-bail spec).
 *
 * - The fused baseline runs the related tests of the in-scope sources with normal parallelism and
 *   no bail; the pristine second run is the same command in a pristine sandbox (R-PM7).
 * - Mutant and canary runs run only the selected test files, sequentially, bailing at the first
 *   failure (unless `--no-bail`). Canaries and mutants share their argv exactly (R-PM1).
 * - Caches are private: vitest runs with `--no-cache` (its record of earlier results) and with its
 *   module cache off (module-cache.ts has the rest); jest gets a cache dir per sandbox and a
 *   path-order sequencer, so `killedBy` does not depend on earlier runs (M6).
 * - Snapshots are never written (`CI=1`, `--ci`, and `--update=none` on vitest ≥ 5).
 */
import type { JsRunner } from "./detect.ts";
import { parseVersion } from "./detect.ts";
import { cacheOffPath } from "./module-cache.ts";

export interface JsArgvInput {
  readonly runner: JsRunner;
  readonly entry: string;
  readonly version: string;
  /** Absolute results file. */
  readonly outputFile: string;
  /** This sandbox's private cache dir, emptied before every run. */
  readonly cacheDir: string;
  /** vitest: what is known of its module cache (`moduleCacheOf`); null for jest. */
  readonly moduleCache: { readonly named: boolean; readonly owed: boolean } | null;
  /** Jest: the path-order sequencer module. */
  readonly sequencer: string;
}

/** Paths that start with `-` must never read as options (review m5 for pytest, same here). */
function safePaths(paths: readonly string[]): string[] {
  return paths.map((p) => (p.startsWith("-") ? `./${p}` : p));
}

/** vitest's module cache, off (PE-31). A vitest whose code does not name the setting rejects the flags. */
function moduleCacheOff(input: JsArgvInput): string[] {
  if (input.moduleCache?.owed !== true) {
    return [];
  }
  const reporter = `--reporter=${cacheOffPath(input.outputFile)}`;
  if (!input.moduleCache.named) {
    return [reporter];
  }
  const major = parseVersion(input.version)?.[0] ?? 0;
  const at = major === 4 ? "--experimental.fsModuleCache" : "--fsModuleCache";
  return [reporter, `${at}=false`, `${at}Path=${input.cacheDir}`];
}

const vitestCommon = (input: JsArgvInput): string[] => {
  const major = parseVersion(input.version)?.[0] ?? 0;
  return [
    "--reporter=json",
    `--outputFile=${input.outputFile}`,
    "--no-cache",
    ...moduleCacheOff(input),
    "--coverage.enabled=false",
    // A type error in a source file (often a generated file the sandbox lacks) is no failing test.
    // Failing type tests still fail.
    "--typecheck.ignoreSourceErrors=true",
    "--allowOnly",
    "--passWithNoTests",
    "--watch=false",
    ...(major >= 5 ? ["--update=none"] : []),
  ];
};

/**
 * vitest 3.0 to 3.2.3 derive a minimum from the CPU count and crash when `--maxWorkers` is below it.
 * vitest 4 dropped the minimum.
 */
function workerArgs(input: JsArgvInput, workers: number): string[] {
  const minimum = parseVersion(input.version)?.[0] === 3 ? ["--minWorkers=1"] : [];
  return [`--maxWorkers=${workers}`, ...minimum];
}

const jestCommon = (input: JsArgvInput): string[] => [
  "--ci",
  "--coverage=false",
  "--watchman=false",
  "--json",
  // A project's own reporter (an upload, a report file) can fail the run after every test passed.
  "--reporters=default",
  `--outputFile=${input.outputFile}`,
  `--cacheDirectory=${input.cacheDir}`,
  `--testSequencer=${input.sequencer}`,
  "--passWithNoTests",
  "--watchAll=false",
];

/** The fused baseline (and its pristine twin): related tests of `sources`, `workers` wide. */
export function baselineArgv(
  input: JsArgvInput,
  sources: readonly string[],
  workers: number,
): string[] {
  if (input.runner === "vitest") {
    return [
      input.entry,
      "related",
      ...safePaths(sources),
      "--run",
      ...vitestCommon(input),
      // The JSON reporter prints nothing about an unhandled error; this one names it.
      "--reporter=dot",
      ...workerArgs(input, workers),
    ];
  }
  return [
    input.entry,
    "--findRelatedTests",
    ...safePaths(sources),
    ...jestCommon(input),
    `--maxWorkers=${workers}`,
  ];
}

/** One mutant or canary run over the selected test files, in path order. */
export function mutantArgv(
  input: JsArgvInput,
  testFiles: readonly string[],
  bail: boolean,
): string[] {
  const files = safePaths([...testFiles].sort());
  if (input.runner === "vitest") {
    return [
      input.entry,
      "run",
      ...files,
      ...vitestCommon(input),
      "--no-file-parallelism",
      ...workerArgs(input, 1),
      ...(bail ? ["--bail=1"] : []),
    ];
  }
  return [
    input.entry,
    "--runTestsByPath",
    ...files,
    "--runInBand",
    ...(bail ? ["--bail=1"] : []),
    ...jestCommon(input),
  ];
}

/**
 * The jest test sequencer: sorts by path and keeps no history (M6). Plain CommonJS with no
 * imports, so it resolves from anywhere and works on jest 29 and 30.
 */
export const JEST_SEQUENCER = `'use strict';
class PathOrder {
  sort(tests) { return tests.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); }
  allFailedTests(tests) { return tests; }
  cacheResults() {}
  shard(tests) { return tests; }
}
module.exports = PathOrder;
`;
