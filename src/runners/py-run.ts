/**
 * What the engine needs to run Python mutants (02 §2.6-§2.8 for pytest): the run-wide Python
 * inputs, the per-package job, static candidates from the helper's import graph, the child's
 * `PYTHONPATH`, and the plugin's results in the engine's normalised shape.
 */
import type { MutantRecord } from "../core/mutant-types.ts";
import type { FsPort } from "../core/ports.ts";
import type { ParsedResults, TestResult } from "../core/run-types.ts";
import type { PythonHelper } from "../lang/py/helper.ts";
import type { PythonEnvironment } from "../lang/py/interpreter.ts";
import { readPytestConfig } from "../lang/py/project.ts";
import type { LineRange } from "../lang/py/protocol.ts";
import { nodeFile, type PytestResult } from "./pytest.ts";

/** Run-wide Python inputs, prepared before generation (core/python.ts). */
export interface PythonRun {
  readonly environment: PythonEnvironment;
  /** The plugin's bytes, read before any spawn (TC-ACT-041). */
  readonly plugin: Buffer;
  /** Probe site and anchor text per mutant span (`siteKey(file, patch.start, patch.end)`). */
  readonly sites: ReadonlyMap<string, LineRange>;
  readonly anchors: ReadonlyMap<string, string>;
  readonly helper: Pick<PythonHelper, "imports" | "validate">;
  /** The front end's run root (helper copy, scratch), handed to the reaper (R-PM6). */
  readonly root?: string;
}

/** The pytest part of a job (`Job.pytest`). */
export interface PytestJob {
  readonly python: string;
  readonly run: PythonRun;
}

const VENV_SEGMENT = /^(\.venv|venv|\.tox|\.nox|site-packages|node_modules|__pycache__)$/;
const TEST_FILE = /^(test_[^/]*|[^/]*_test)\.py$/;

/** Python files of a package, package-relative, without virtualenvs and caches. */
export function packagePythonFiles(seed: readonly string[], pkg: string): string[] {
  const prefix = pkg === "" ? "" : `${pkg}/`;
  const venvs = seed
    .filter((p) => p.endsWith("/pyvenv.cfg") || p === "pyvenv.cfg")
    .map((p) => p.slice(0, p.lastIndexOf("/") + 1));
  return seed
    .filter((p) => p.startsWith(prefix) && p.endsWith(".py"))
    .filter((p) => !venvs.some((v) => v !== "" && p.startsWith(v)))
    .map((p) => p.slice(prefix.length))
    .filter((p) => !p.split("/").some((s) => VENV_SEGMENT.test(s)))
    .sort();
}

export function isTestFile(rel: string): boolean {
  return TEST_FILE.test(rel.slice(rel.lastIndexOf("/") + 1));
}

/**
 * Stage 1 (02 §2.6): test files whose import closure reaches each mutated file, from the helper's
 * graph over the sandbox copy. Keys and values are package-relative.
 */
export function staticCandidates(
  helper: PythonRun["helper"],
  fs: FsPort,
  input: {
    readonly root: string;
    readonly files: readonly string[];
    readonly targets: readonly string[];
  },
): ReadonlyMap<string, readonly string[]> {
  const pythonpath = readPytestConfig(input.root, (p) => fs.readFile(p)).pythonpath;
  return helper.imports({
    root: input.root,
    files: input.files,
    tests: input.files.filter(isTestFile),
    targets: input.targets,
    pythonpath: [...pythonpath],
  }).candidates;
}

/**
 * `PYTHONPATH=<sandbox source roots>:<runRoot>/py` (02 §2.7): the package root, `src/` when it
 * exists, the ini `pythonpath` entries, then the plugin directory. They come first, so the
 * sandbox copy beats an editable install's `.pth` path.
 */
export function pythonPath(fs: FsPort, pkgDir: string, pluginDir: string): string {
  const ini = readPytestConfig(pkgDir, (p) => fs.readFile(p)).pythonpath;
  const roots = [pkgDir];
  if (fs.lstat(`${pkgDir}/src`)?.kind === "dir") {
    roots.push(`${pkgDir}/src`);
  }
  for (const entry of ini) {
    // Only package-relative entries inside the package: never `..` or an absolute path.
    const clean = entry
      .split("/")
      .filter((s) => s !== "" && s !== ".")
      .join("/");
    if (clean !== "" && !entry.startsWith("/") && !clean.split("/").includes("..")) {
      roots.push(`${pkgDir}/${clean}`);
    }
  }
  return [...new Set(roots), pluginDir].join(":");
}

function outcomeOf(kind: string): TestResult["outcome"] {
  switch (kind) {
    case "passed":
    case "xpassed":
      // A non-strict xpass is a pass; pytest reports a strict one as `failed`.
      return "passed";
    case "skipped":
      return "skipped";
    case "xfailed":
      return "xfailed";
    default:
      return "failed";
  }
}

/**
 * The plugin's result in the engine's shape. A node ID without `::` that errored is a module that
 * failed to collect (a load error, 02 §2.8 row 11). Ids stay pytest's node IDs; `file` is made
 * repo-relative with the package prefix.
 *
 * Review M1 (P4-W4): the file is written inside the project's own process, so it is checked
 * against the process's exit status. A file that reports failures (or a failing exit status)
 * from a process that exited 0 is not evidence: it is treated as no results at all, so the run
 * can never be a survivor or a kill on its word.
 */
export function parsedFromPytest(
  result: PytestResult,
  pkg: string,
  exitStatus: number | null,
): ParsedResults | null {
  const prefix = pkg === "" ? "" : `${pkg}/`;
  const failing = result.outcomes.some((o) => o.outcome === "failed" || o.outcome === "error");
  if (exitStatus === 0 && (failing || result.exitstatus !== 0)) {
    return null;
  }
  const tests: TestResult[] = [];
  const fileErrors: Array<{ file: string; message: string }> = [];
  const fileDurations = new Map<string, number>();
  for (const o of result.outcomes) {
    const file = `${prefix}${nodeFile(o.nodeid)}`;
    if (o.outcome === "error" && !o.nodeid.includes("::")) {
      fileErrors.push({ file, message: o.message ?? "collection error" });
      continue;
    }
    tests.push({
      id: o.nodeid,
      file,
      outcome: outcomeOf(o.outcome),
      message: o.message,
      durationMs: o.durationMs,
    });
    fileDurations.set(file, (fileDurations.get(file) ?? 0) + o.durationMs);
  }
  return { tests, fileErrors, fileDurations };
}

/** Node durations by id (pytest selection is per node, not per file). */
export function nodeDurations(result: ParsedResults): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const t of result.tests) {
    out.set(t.id, (out.get(t.id) ?? 0) + t.durationMs);
  }
  return out;
}

/** The mutants of a pytest job grouped by file, sorted. */
export function byFile(mutants: readonly MutantRecord[]): Map<string, MutantRecord[]> {
  const out = new Map<string, MutantRecord[]>();
  for (const m of mutants) {
    out.set(m.file, [...(out.get(m.file) ?? []), m]);
  }
  return out;
}
