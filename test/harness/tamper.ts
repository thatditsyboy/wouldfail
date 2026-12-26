/**
 * Runs the tamper engine the way a run would: the pipeline front half (range, diff, classify)
 * against a fixture repo, then `analyzeTamper` with the real Python helper when an interpreter
 * is available. Returns the scope analysis too, for assertions on `skipped[]`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeFs } from "../../src/core/fs-port.ts";
import { analyzeTamper } from "../../src/core/pipeline.ts";
import type { Context, TamperFinding, TamperResult } from "../../src/core/types.ts";
import { spawnSyncPort } from "../../src/git/exec.ts";
import { findPythonAsset, HELPER_FILE, PythonHelper } from "../../src/lang/py/helper.ts";
import type { PythonEnvironment } from "../../src/lang/py/interpreter.ts";
import type { PythonFactsPort } from "../../src/tamper/types.ts";
import type { FixtureRepo } from "./fixture-repo.ts";
import { testPython } from "./python.ts";
import { type ScopeOptions, type ScopeRun, scopeOf } from "./scope.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch: string[] = [];

function environment(python: string): PythonEnvironment {
  const out = spawnSync(python, ["-I", "-c", "import sys; print(*sys.version_info[:3])"], {
    encoding: "utf8",
  });
  return {
    python,
    version: out.stdout.trim().split(" ").map(Number),
    implementation: "cpython",
    pytest: null,
    xdist: false,
    cov: false,
    randomly: false,
    pytestPlugins: [],
  };
}

let shared: PythonFactsPort | null | undefined;

/** The Python facts port backed by the real helper, or null when no interpreter >= 3.10 exists. */
export function pythonFacts(): PythonFactsPort | null {
  if (shared !== undefined) {
    return shared;
  }
  const python = testPython();
  if (python === null) {
    shared = null;
    return shared;
  }
  const cwd = mkdtempSync(join(tmpdir(), "wf-tamper-py-"));
  scratch.push(cwd);
  shared = new PythonHelper({
    proc: spawnSyncPort,
    environment: environment(python),
    helperPath: findPythonAsset(nodeFs, join(ROOT, "src", "lang", "py"), HELPER_FILE),
    cwd,
    env: {},
  });
  return shared;
}

/**
 * QA C13 for the tamper suites: no Python facts port skips Python rows only off CI. Under CI they
 * run, and `requireFacts` fails each one by name.
 */
export function skipFacts(): boolean {
  return pythonFacts() === null && process.env["CI"] === undefined;
}
export function requireFacts(): void {
  if (pythonFacts() === null) {
    throw new Error("CI needs a Python 3.10+ for the tamper facts: set WOULDFAIL_TEST_PYTHONS");
  }
}

export function cleanupTamper(): void {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface TamperRun {
  readonly scope: ScopeRun;
  readonly result: TamperResult;
}

export function tamperOf(repo: FixtureRepo, options: ScopeOptions = {}): TamperRun {
  const scope = scopeOf(repo, { range: "main...feature", ...options });
  const context: Context = options.context ?? "cli";
  const result = analyzeTamper(scope, { context, python: pythonFacts() });
  return { scope, result };
}

/** Compact `rule severity file:line` lines, for readable assertions. */
export function brief(findings: readonly TamperFinding[]): string[] {
  return findings.map((f) => `${f.rule} ${f.severity} ${f.file}:${f.line}`);
}
