/**
 * Action test harness (06 §1.2 level A, PR tier): schema-valid report v1 documents built from a
 * few numbers, and a runner that executes one Action step on real files in a temp dir (event
 * payload, `$GITHUB_OUTPUT`, `$GITHUB_STEP_SUMMARY`, `$RUNNER_TEMP`) with `fetch` pointed at the
 * fake GitHub API.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionEngine } from "../../src/action/engine.ts";
import type { ActionIo, StepSignal, StepTrap } from "../../src/action/io.ts";
import { runAction } from "../../src/action/run-action.ts";
import { nodeFs } from "../../src/core/fs-port.ts";
import type {
  ReportErrorClass,
  ReportMutant,
  ReportTamper,
  ReportV1,
} from "../../src/core/report-types.ts";

export const BASE_SHA = "b".repeat(40);
export const HEAD_SHA = "c".repeat(40);
/** The nonce of run 42, attempt 1 (`stepEnv`'s run) that report and badge steps expect (P7-15). */
export const TEST_NONCE = `42.1.${"ab".repeat(16)}`;

export interface MutantSpec {
  readonly status: ReportMutant["status"];
  readonly file?: string;
  readonly line?: number;
  readonly anchor?: readonly [number, number];
  readonly operator?: ReportMutant["operator"];
  readonly original?: string;
  readonly replacement?: string;
}

export interface ReportSpec {
  readonly mutants?: readonly MutantSpec[];
  readonly tamper?: readonly Partial<ReportTamper>[];
  readonly mode?: "gate" | "observe";
  readonly failOn?: "fail" | "warn";
  readonly verdict?: ReportV1["summary"]["verdict"];
  readonly error?: {
    readonly code: string;
    readonly class: ReportErrorClass;
    readonly message?: string;
  };
  readonly head?: string;
  readonly files?: readonly string[];
  readonly thresholds?: { readonly warnBelow: number; readonly failBelow: number };
  /** `run.nonce`; `TEST_NONCE` when absent. */
  readonly nonce?: string | null;
}

function mutant(spec: MutantSpec, i: number): ReportMutant {
  const file = spec.file ?? "src/a.ts";
  const line = spec.line ?? 10 + i;
  const [anchorLine, anchorEnd] = spec.anchor ?? [line, line];
  const killed = spec.status === "killed";
  const covered = spec.status !== "uncovered";
  return {
    id: `m${i + 1}`,
    fingerprint: `${file}#boundary#${(i + 1).toString(16).padStart(8, "0")}`,
    file,
    package: ".",
    function: "f",
    line,
    column: 1,
    endLine: line,
    endColumn: 5,
    anchor: { line: anchorLine, endLine: anchorEnd },
    operator: spec.operator ?? "boundary",
    original: spec.original ?? "a > b",
    replacement: spec.replacement ?? "a >= b",
    lineText: { original: "if (a > b) {", mutated: "if (a >= b) {" },
    status: spec.status,
    statusReason: null,
    duplicateOf: null,
    tests: covered ? ["src/a.test.ts"] : [],
    coveringTests: covered ? ["a > works"] : [],
    coveringTestsTruncated: false,
    killedBy: killed ? "a > works" : null,
    failureMessage: null,
    failingTests: null,
    failingTestsComplete: null,
    escalated: false,
  };
}

/** A report v1 document that passes the schema and the invariants. */
const CAUGHT: ReadonlySet<string> = new Set(["killed", "timeout"]);
const SCORED: ReadonlySet<string> = new Set(["killed", "timeout", "survived", "uncovered"]);

export function makeReport(spec: ReportSpec = {}): ReportV1 {
  const mutants = (spec.mutants ?? []).map(mutant);
  const count = (s: ReportMutant["status"]) => mutants.filter((m) => m.status === s).length;
  const killed = count("killed");
  const timeout = count("timeout");
  const survived = count("survived");
  const uncovered = count("uncovered");
  const caught = killed + timeout;
  const scored = caught + survived + uncovered;
  const tamper: ReportTamper[] = (spec.tamper ?? []).map((t) => ({
    rule: t.rule ?? "T01",
    severity: t.severity ?? "error",
    file: t.file ?? "src/a.test.ts",
    line: t.line ?? 3,
    span: t.span ?? "line",
    baseLine: t.baseLine ?? null,
    message: t.message ?? "a test was skipped",
    evidence: t.evidence ?? "it.skip(",
    fix: t.fix ?? "remove the skip",
  }));
  const errors = tamper.filter((t) => t.severity === "error").length;
  const error =
    spec.error === undefined
      ? null
      : {
          code: spec.error.code,
          class: spec.error.class,
          message: spec.error.message ?? "the run could not be measured",
          hint: "fix it",
          failingTests: [],
          failingTestCount: 0,
          causes: [spec.error.code],
          details: [
            {
              code: spec.error.code,
              class: spec.error.class,
              message: spec.error.message ?? "the run could not be measured",
              hint: "fix it",
              failingTests: [],
              failingTestCount: 0,
            },
          ],
        };
  const verdict = error !== null ? "error" : (spec.verdict ?? "pass");
  const mode = spec.mode ?? "observe";
  const files = spec.files ?? ["src/a.ts"];
  return {
    schemaVersion: 1,
    tool: { name: "wouldfail", version: "0.0.0" },
    run: {
      range: {
        input: null,
        kind: "merge-base",
        base: BASE_SHA,
        head: spec.head ?? HEAD_SHA,
        defaultBranch: null,
      },
      mode,
      failOnUnmeasured: false,
      failOn: spec.failOn ?? "fail",
      context: "action",
      policySource: "base",
      seed: 1,
      noBail: false,
      changedTests: [],
      nonce: spec.nonce === undefined ? TEST_NONCE : spec.nonce,
      thresholds: {
        warnBelow: spec.thresholds?.warnBelow ?? 0.8,
        failBelow: spec.thresholds?.failBelow ?? 0.6,
        minMutants: 5,
        fileFloor: "warn",
      },
      caps: { maxMutants: 50, maxMutantsPerLine: 2, budgetSec: 300 },
      concurrency: 2,
      packages: [],
      node: "node 24.0.0",
      python: null,
      pythonVersion: null,
      platform: "linux-x64",
      candidates: mutants.length,
      sampled: false,
      incomplete: false,
      canaries: { count: 2, passed: 2 },
      anomalies: 0,
      staleEquivalents: [],
      linesSampled: null,
      filesSampled: null,
      linesSkipped: { assertion: 0, import: 0, "literal-constant": 0, logging: 0, "type-only": 0 },
      notRunReason: null,
      startedAt: "2026-12-11T00:00:00.000Z",
    },
    summary: {
      verdict,
      scoreVerdict: verdict === "error" ? "pass" : verdict,
      tamperVerdict: errors > 0 ? "fail" : "pass",
      floorVerdict: "pass",
      score: scored === 0 ? null : caught / scored,
      caught,
      scored,
      counts: { killed, timeout, survived, uncovered },
      excluded: {
        invalid: count("invalid"),
        ignored: count("ignored"),
        equivalent: count("equivalent"),
        notRun: count("not-run"),
      },
      tamper: { errors, warnings: tamper.length - errors },
      exitCode: error !== null ? 3 : mode === "gate" && verdict === "fail" ? 1 : 0,
      error,
    },
    files: files.map((path) => ({
      path,
      role: path.includes(".test.") ? "test" : "source",
      language: "ts",
      changedLines: 3,
      mutants: mutants.filter((m) => m.file === path).length,
      // Per-file counts match mutants[] (the artifact invariants, P6-W1).
      caught: mutants.filter((m) => m.file === path && CAUGHT.has(m.status)).length,
      scored: mutants.filter((m) => m.file === path && SCORED.has(m.status)).length,
      floor: null,
      floorReason: null,
      noMutantReason: null,
      unmeasuredReason: null,
      unsampledLines: [],
      skippedLines: [],
    })),
    skipped: [],
    unmutated: [],
    notSampled: [],
    mutants,
    tamper,
    timing: {
      totalMs: 1,
      phases: { scope: 0, generate: 0, sandbox: 0, baseline: 0, mutants: 0, report: 0 },
      perMutantMs: {},
    },
    notices: [],
  };
}

export interface StepEnv {
  readonly dir: string;
  readonly temp: string;
  readonly workspace: string;
  readonly env: Record<string, string>;
  output(): Map<string, string>;
  summary(): string;
  writeResults(report: unknown): void;
  cleanup(): void;
}

/** A runner sandbox: event file, output files and RUNNER_TEMP in a fresh temp dir. */
export function stepEnv(options: {
  readonly event: string;
  readonly payload: unknown;
  readonly inputs: Readonly<Record<string, string>>;
  readonly apiUrl?: string;
  readonly workspace?: string;
  readonly extra?: Readonly<Record<string, string>>;
}): StepEnv {
  const dir = mkdtempSync(join(tmpdir(), "wf-action-"));
  const temp = join(dir, "temp");
  const workspace = options.workspace ?? join(dir, "workspace");
  mkdirSync(temp, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(dir, "event.json"), JSON.stringify(options.payload));
  writeFileSync(join(dir, "output"), "");
  writeFileSync(join(dir, "summary"), "");
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: dir,
    GITHUB_EVENT_NAME: options.event,
    GITHUB_EVENT_PATH: join(dir, "event.json"),
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_WORKSPACE: workspace,
    GITHUB_OUTPUT: join(dir, "output"),
    GITHUB_STEP_SUMMARY: join(dir, "summary"),
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_API_URL: options.apiUrl ?? "http://127.0.0.1:9",
    GITHUB_WORKFLOW_REF: "acme/widgets/.github/workflows/wouldfail.yml@refs/pull/7/merge",
    RUNNER_TEMP: temp,
    ...options.extra,
  };
  const mode = options.inputs["mode"];
  // The job output the templates pass from analyze to report and badge (P7-15).
  const inputs =
    (mode === "report" || mode === "badge") && !("run-nonce" in options.inputs)
      ? { ...options.inputs, "run-nonce": TEST_NONCE }
      : options.inputs;
  for (const [name, value] of Object.entries(inputs)) {
    env[`INPUT_${name.toUpperCase()}`] = value;
  }
  return {
    dir,
    temp,
    workspace,
    env,
    output() {
      const text = readFileSync(join(dir, "output"), "utf8");
      const out = new Map<string, string>();
      for (const match of text.matchAll(/^([a-z-]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) {
        out.set(match[1] ?? "", match[3] ?? "");
      }
      return out;
    },
    summary: () => readFileSync(join(dir, "summary"), "utf8"),
    writeResults(report) {
      mkdirSync(join(temp, "wouldfail"), { recursive: true });
      writeFileSync(
        join(temp, "wouldfail", "results.json"),
        typeof report === "string" ? report : JSON.stringify(report),
      );
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A process trap a test drives: `signal` delivers a signal, `crash` an uncaught error. */
export class FakeTrap implements StepTrap {
  private handlers: Parameters<StepTrap["install"]>[0] | null = null;
  installs = 0;

  install(handlers: Parameters<StepTrap["install"]>[0]): () => void {
    this.handlers = handlers;
    this.installs++;
    return () => {
      this.handlers = null;
    };
  }

  get installed(): boolean {
    return this.handlers !== null;
  }

  signal(signal: StepSignal): void {
    this.handlers?.onSignal(signal);
  }

  crash(error: unknown): number | null {
    return this.handlers === null ? null : this.handlers.onFatal(error);
  }
}

export const noEngine: ActionEngine = {
  scope() {
    throw new Error("the engine must not run in this mode");
  },
  run() {
    throw new Error("the engine must not run in this mode");
  },
};

export interface StepResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one step with real files, real fetch and the given engine. */
export async function runStep(
  step: StepEnv,
  engine: ActionEngine = noEngine,
  extra: Partial<ActionIo> = {},
): Promise<StepResult> {
  let stdout = "";
  let stderr = "";
  let counter = 0;
  const code = await runAction({
    env: step.env,
    fs: nodeFs,
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    clock: { now: () => Date.parse("2026-12-11T10:00:00Z"), monotonic: () => 0 },
    randomBytes: (size) => Buffer.alloc(size, ++counter),
    fetch: (url, init) => fetch(url, init),
    sleep: () => Promise.resolve(),
    engine,
    ...extra,
  });
  return { code, stdout, stderr };
}

/** A `pull_request` payload. */
export function prPayload(
  options: { number?: number; head?: string; base?: string; fork?: boolean } = {},
) {
  return {
    pull_request: {
      number: options.number ?? 7,
      base: { sha: options.base ?? BASE_SHA },
      head: {
        sha: options.head ?? HEAD_SHA,
        repo: { full_name: options.fork === true ? "mallory/widgets" : "acme/widgets" },
      },
    },
    repository: { default_branch: "main" },
  };
}

/** A `push` payload. */
export function pushPayload(before: string, after: string, ref = "refs/heads/main") {
  return { ref, before, after, repository: { default_branch: "main" } };
}
