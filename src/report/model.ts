/**
 * The report model (02 §3.1 as amended, §2.11): one pure function from what the pipeline found
 * to report v1 and the process exit code. Every reporter renders this object; nothing else
 * decides a verdict.
 *
 * Entry point for the `run` command: `buildReport(input)`. The command passes the scope result,
 * the generation result (`ChangePlan` fits `GenerationInput` as is), the classified outcome of
 * every selected mutant, the tamper engine's findings and any cannot-measure errors it hit, and
 * prints `report` with a reporter, then exits with `exitCode`.
 *
 * Rules that hold whatever the caller passes:
 * - Any cause (scope, analysis, the caller's errors, or the outcomes themselves) makes the verdict
 *   `error`; an error is never rendered as a pass (BT-7, R-PM4).
 * - A run that stops before execution (`execution: null`) lists no mutants and says
 *   `run.notRunReason: "cannot-measure"` (OQ-02). Selected mutants with no execution and no
 *   cause are a caller bug, reported as WF-E401, never as a pass.
 * - Scope T08 findings count in the tamper verdict before the Phase 5 engine exists (m7).
 */
import { type Advisory, advisoryOf } from "../core/errors.ts";
import { moveNotice } from "../core/move-notice.ts";
import { type MutantPlan, type MutantRecord, NO_CANARY_SITE } from "../core/mutant-types.ts";
import type {
  ExitCode,
  FinalVerdict,
  ReportError,
  ReportFile,
  ReportMutant,
  ReportTiming,
  ReportV1,
  ScoreVerdict,
  UnmeasuredReason,
} from "../core/report-types.ts";
import { VERSION } from "../core/version.ts";
import { cap, sanitize } from "../render/escape.ts";
import {
  type AnalysisFailureInput,
  analysisCauses,
  type Cause,
  type CauseInput,
  executionCauses,
  invalidBreakCauses,
  orderCauses,
  overallClass,
  scopeCauses,
  wasExecuted,
} from "../score/causes.ts";
import { exitCode, gateExit } from "../score/exit.ts";
import {
  caughtOf,
  fileFloor,
  finalVerdict,
  scoredOf,
  scoreOf,
  scoreVerdict,
  type Tally,
  tally,
  tamperVerdict,
  worst,
} from "../score/score.ts";
import type { ExecutionInput, MutantOutcome, ReportInput } from "./input.ts";
import { redactInput } from "./redact-input.ts";
import { json, runOf, skippedLinesOf } from "./run-info.ts";
import {
  scopeFinding,
  type TamperFindingInput,
  tamperList,
  timeoutFinding,
  unmeasurableFinding,
} from "./tamper.ts";
import { describe, NO_SITE_HINT, NO_SITE_LIMIT, settleUnknowns } from "./uncertain.ts";

export interface BuiltReport {
  readonly report: ReportV1;
  /** The CLI process exit; equals `report.summary.exitCode`. */
  readonly exitCode: ExitCode;
  /** Notices the report itself decided (P4-D13's WF-W210), for the human output. */
  readonly advisories: readonly Advisory[];
}

const jsonLines = (text: string) => cap(sanitize(text, "json", "keep"), 1000);
const sorted = (items: readonly string[]) =>
  [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

function mutantEntry(
  m: MutantRecord,
  outcome: MutantOutcome | null,
  noBail: boolean,
): ReportMutant {
  const status = outcome?.status ?? m.status;
  const covering = outcome?.coveringTests ?? [];
  const tests =
    status === "uncovered" ? [] : sorted(outcome?.tests ?? []).map((t) => json(t, 1024));
  return {
    id: m.id,
    fingerprint: m.fingerprint,
    file: m.file,
    package: json(outcome?.package ?? "", 4096),
    function: json(m.function, 160),
    line: m.line,
    column: m.column,
    endLine: m.endLine,
    endColumn: m.endColumn,
    anchor: { line: m.anchor.line, endLine: m.anchor.endLine },
    operator: m.operator,
    original: json(m.original, 160),
    replacement: json(m.replacement, 160),
    lineText: { original: jsonLines(m.lineText.original), mutated: jsonLines(m.lineText.mutated) },
    status,
    statusReason: outcome === null ? m.statusReason : outcome.statusReason,
    duplicateOf: m.duplicateOf,
    tests,
    coveringTests: sorted(covering)
      .slice(0, noBail ? undefined : 20)
      .map((t) => json(t, 1024)),
    killedBy:
      status === "survived" || outcome?.killedBy == null ? null : json(outcome.killedBy, 1024),
    failureMessage: outcome?.failureMessage == null ? null : json(outcome.failureMessage, 500),
    coveringTestsTruncated: !noBail && covering.length > 20,
    failingTests:
      noBail && outcome !== null
        ? sorted(outcome.failingTests ?? []).map((t) => json(t, 1024))
        : null,
    failingTestsComplete:
      noBail && outcome !== null ? (outcome.failingTestsComplete ?? true) : null,
    escalated: outcome?.escalated === true,
  };
}

/** The ids that ran: the dispatched ones, then escalations that have an outcome (PR-3A-12). */
export function ranIds(plan: MutantPlan, execution: ExecutionInput | null): string[] {
  const escalated = (plan.reserve ?? [])
    .filter((m) => execution?.outcomes.get(m.id)?.escalated === true)
    .map((m) => m.id);
  return [...plan.dispatch, ...escalated];
}

/** Selected mutants take their outcome; the rest keep the planner's status (R-QA26, clamp). */
function mutantsOf(plan: MutantPlan, execution: ExecutionInput, noBail: boolean): ReportMutant[] {
  const selected = new Set(plan.dispatch);
  const aborted: MutantOutcome = {
    status: "not-run",
    statusReason: "aborted",
    package: "",
    tests: [],
    coveringTests: [],
    killedBy: null,
    failureMessage: null,
    durationMs: 0,
  };
  const escalated = (plan.reserve ?? []).flatMap((m) => {
    const outcome = execution.outcomes.get(m.id);
    return outcome?.escalated === true ? [mutantEntry(m, outcome, noBail)] : [];
  });
  return [
    ...plan.mutants.map((m) =>
      selected.has(m.id)
        ? mutantEntry(m, execution.outcomes.get(m.id) ?? aborted, noBail)
        : mutantEntry(m, null, noBail),
    ),
    ...escalated,
  ];
}

/**
 * PE-28: why a changed source file with code that runs has nothing measured, or null. A file whose
 * mutants are uncovered is measured (they are misses), one the cap left out is named `notSampled`,
 * and one whose mutants all ran without a usable result is the file floor's (R-PM1).
 */
function unmeasuredReason(
  input: ReportInput,
  file: ReportInput["scope"]["files"][number],
  own: readonly ReportMutant[],
): UnmeasuredReason | null {
  const generation = input.generation;
  if (
    file.role !== "source" ||
    file.changedLines === 0 ||
    generation === null ||
    input.execution === null ||
    generation.plan.notSampled.includes(file.path)
  ) {
    return null;
  }
  if (own.length === 0) {
    const account = generation.files.find((f) => f.path === file.path);
    return account?.executable === false ? null : "no break fits the changed lines";
  }
  const t = tally(own.map((m) => m.status));
  if (scoredOf(t) > 0 || t.notRun > 0 || own.some(wasExecuted)) {
    return null;
  }
  return t.invalid === 0 ? "every break was equivalent or suppressed" : "no break gave valid code";
}

function filesOf(input: ReportInput, mutants: readonly ReportMutant[]): ReportFile[] {
  const accounts = new Map((input.generation?.files ?? []).map((f) => [f.path, f]));
  const unsampled = input.generation?.plan.unsampledLines ?? new Map<string, readonly number[]>();
  const uncoveredFiles = new Set(input.execution?.noCoveringTests ?? []);
  return input.scope.files.map((f): ReportFile => {
    const own = mutants.filter((m) => m.file === f.path);
    const t = tally(own.map((m) => m.status));
    const source = f.role === "source" && input.execution !== null;
    const { floor, reason } = source
      ? fileFloor(
          {
            tally: t,
            executed: own.filter(wasExecuted).length,
            noCoveringTests: uncoveredFiles.has(f.path),
          },
          input.settings.thresholds.fileFloor,
        )
      : { floor: null, reason: null };
    const account = accounts.get(f.path);
    return {
      path: f.path,
      role: f.role,
      language: f.language,
      changedLines: f.changedLines,
      mutants: own.length,
      caught: caughtOf(t),
      scored: scoredOf(t),
      floor,
      floorReason: reason,
      noMutantReason: account?.reason ?? null,
      unmeasuredReason: unmeasuredReason(input, f, own),
      unsampledLines: [...(unsampled.get(f.path) ?? [])],
      skippedLines: skippedLinesOf(account?.uncovered ?? []),
    };
  });
}

/** Every cause, from scope through execution, before OQ-01 ordering. */
function causeInputsOf(input: ReportInput): CauseInput[] {
  const failures = input.analysisFailures ?? [];
  const covered = new Set(failures.map((f) => f.path));
  const parse = (input.generation?.parseErrors ?? [])
    .filter((p) => !covered.has(p.path))
    .map(
      (p): AnalysisFailureInput => ({
        ...p,
        message: `parse error: ${p.message}`,
        errorClass: "repo",
        finding: null,
      }),
    );
  const outcomes = input.execution?.outcomes;
  // An escalation the deadline stopped is extra work, not a selected mutant (PLAN §3.6.19).
  const selected = (
    input.generation === null ? [] : ranIds(input.generation.plan, input.execution)
  ).filter((id) => {
    const o = outcomes?.get(id);
    return !(o?.escalated === true && o.status === "not-run");
  });
  const execution =
    outcomes === undefined
      ? []
      : executionCauses(
          selected.map(
            (id) => outcomes.get(id) ?? { status: "not-run" as const, statusReason: "aborted" },
          ),
        );
  const invalid = (input.generation?.plan.mutants ?? []).filter((m) => m.status === "invalid");
  const orphan: CauseInput[] =
    input.execution === null && selected.length > 0 && input.errors.length === 0
      ? [
          {
            code: "WF-E401",
            message: "internal error: mutants were selected but no execution result was recorded",
          },
        ]
      : [];
  return [
    ...scopeCauses(input.scope, input.context),
    ...analysisCauses([...failures, ...parse]),
    ...input.errors,
    ...execution,
    ...(input.execution === null ? [] : invalidBreakCauses(selected.length, invalid)),
    ...orphan,
  ];
}

function errorOf(causes: readonly Cause[], redact: (text: string) => string): ReportError | null {
  const first = causes[0];
  if (first === undefined) {
    return null;
  }
  // The IDs were deduplicated raw (causes.ts), so two that only redaction makes equal stay two.
  const failing = (c: Cause) => ({
    failingTests: c.failingTests.slice(0, 10).map((t) => json(redact(t), 1024)),
    failingTestCount: c.failingTests.length,
  });
  const details = causes.map((c) => ({
    code: c.code,
    class: c.errorClass,
    message: json(c.message, 2000),
    hint: c.hint,
    ...failing(c),
  }));
  return {
    code: first.code,
    class: overallClass(causes),
    message: json(first.message, 2000),
    hint: first.hint,
    ...failing(first),
    causes: causes.map((c) => c.code),
    details,
  };
}

function tamperOf(input: ReportInput, causes: readonly Cause[], t: Tally) {
  const findings: TamperFindingInput[] = [
    ...(input.tamperIncludesScopeFindings === true ? [] : input.scope.findings.map(scopeFinding)),
    ...(input.analysisFailures ?? []).flatMap((f) =>
      f.finding === null ? [] : [scopeFinding(f.finding)],
    ),
    ...causes.flatMap((c) => {
      const f = unmeasurableFinding(c);
      return f === null ? [] : [f];
    }),
    ...input.tamper,
  ];
  const timeout = timeoutFinding(t.timeout, caughtOf(t), scoredOf(t));
  return tamperList(timeout === null ? findings : [...findings, timeout]);
}

function timingOf(input: ReportInput): ReportTiming {
  const perMutantMs: Record<string, number> = {};
  for (const id of input.generation === null
    ? []
    : ranIds(input.generation.plan, input.execution)) {
    const ms = input.execution?.outcomes.get(id)?.durationMs;
    if (ms !== undefined) {
      perMutantMs[id] = Math.max(0, Math.round(ms));
    }
  }
  const { phases } = input.timing;
  return {
    totalMs: input.timing.totalMs,
    phases: {
      scope: phases.scope,
      generate: phases.generate,
      sandbox: phases.sandbox,
      baseline: phases.baseline,
      mutants: phases.mutants,
      report: phases.report,
    },
    perMutantMs,
  };
}

/** FR-42, or `unmeasured` when changed code that runs has nothing scored and no error says why. */
function scoreOrUnmeasured(
  input: ReportInput,
  causes: readonly Cause[],
  t: Tally,
  files: readonly ReportFile[],
): ScoreVerdict {
  const nothing = scoredOf(t) === 0 && files.some((f) => f.unmeasuredReason !== null);
  return nothing && causes.length === 0 ? "unmeasured" : scoreVerdict(t, input.settings.thresholds);
}

function exitOf(
  settings: ReportInput["settings"],
  error: ReportError | null,
  final: ScoreVerdict,
  score: ScoreVerdict,
): ExitCode {
  const unmeasuredFails = score === "unmeasured" && settings.failOnUnmeasured;
  return exitCode(error, settings.mode, final, settings.failOn, unmeasuredFails);
}

/** Score, tamper and floor verdicts of one mutant list. */
function measure(input: ReportInput, causes: readonly Cause[], mutants: readonly ReportMutant[]) {
  const t = tally(mutants.map((m) => m.status));
  const files = filesOf(input, mutants);
  const tamper = tamperOf(input, causes, t);
  const scoreV = scoreOrUnmeasured(input, causes, t, files);
  const tamperV = tamperVerdict(tamper.map((f) => f.severity));
  const floorV = worst(...files.flatMap((f) => (f.floor === null ? [] : [f.floor])));
  const final = finalVerdict(scoreV, tamperV, floorV);
  return { t, files, tamper, scoreV, tamperV, floorV, final };
}

const sum = (counts: Iterable<number>): number => [...counts].reduce((a, b) => a + b, 0);

/** P4-D15: the unknowns decided both ways; the causes with any WF-E307 they raise, the notice. */
function settled(input: ReportInput, mutants: readonly ReportMutant[]) {
  const inputs = causeInputsOf(input);
  const first = orderCauses(inputs);
  const plan = input.generation?.plan ?? null;
  const ran = new Set(plan === null ? [] : ranIds(plan, input.execution));
  const u = settleUnknowns(
    mutants,
    ran,
    (ms) => measure(input, first, ms).final,
    input.decision ?? gateExit(input.settings.failOn),
  );
  const causes = u.cause === null ? first : orderCauses([...inputs, u.cause]);
  // A run that measured nothing for another reason keeps every break as it ended (PE-63).
  const counted = u.counted && causes.length === 0;
  const why = describe(u, "", {
    count: mutants.filter((m) => m.escalated && m.status === "not-run" && ran.has(m.id)).length,
    why: input.execution?.droppedWhy ?? [],
  });
  // Breaks dropped for want of a canary site: a limit of wouldfail, which no budget lifts (PE ruling).
  const noSite = mutants.filter(
    (m) => ran.has(m.id) && m.status === "not-run" && m.statusReason === NO_CANARY_SITE,
  ).length;
  const unknowns = u.notRun + u.unconfirmed + sum(u.unusable.values());
  const limit = noSite > 0 ? `; ${NO_SITE_LIMIT}` : "";
  const advisories =
    u.cause === null && u.notRun + u.unconfirmed + u.unusable.size > 0
      ? [
          advisoryOf(
            "WF-W210",
            counted
              ? `${unknowns} mutant(s) counted as missed, which makes the verdict worse but not the outcome: ${why}${limit}`
              : `${why}; counting them as survived would not change the outcome${limit}`,
            noSite > 0 && noSite === unknowns ? NO_SITE_HINT : undefined,
          ),
        ]
      : [];
  return { causes, advisories, mutants: counted ? u.mutants : mutants };
}

/** The entry point the `run` command calls. Pure: no fs, no process, no clock. */
export function buildReport(raw: ReportInput): BuiltReport {
  // TC-SEC-124: redaction first, before any field is capped, sanitised or split. Everything below,
  // the P4-D15 settling of unknowns (both ways) included, works only on the redacted input.
  const input = redactInput(raw);
  const plan = input.generation?.plan ?? null;
  const execution = input.execution;
  const ran =
    plan === null || execution === null ? [] : mutantsOf(plan, execution, input.noBail === true);
  const { causes, advisories, mutants } = settled(input, ran);
  const { t, files, tamper, scoreV, tamperV, floorV, final } = measure(input, causes, mutants);
  const error = errorOf(causes, raw.redact ?? ((text) => text));
  const verdict: FinalVerdict = error === null ? final : "error";
  const code = exitOf(input.settings, error, final, scoreV);
  const report: ReportV1 = {
    schemaVersion: 1,
    tool: { name: "wouldfail", version: VERSION },
    run: runOf(input, mutants, execution === null && error !== null),
    summary: {
      verdict,
      scoreVerdict: scoreV,
      tamperVerdict: tamperV,
      floorVerdict: floorV,
      // TC-SCR-032: an error is never a score, whatever ran before it stopped. The counts stay.
      score: verdict === "error" ? null : scoreOf(t),
      caught: caughtOf(t),
      scored: scoredOf(t),
      counts: {
        killed: t.killed,
        timeout: t.timeout,
        survived: t.survived,
        uncovered: t.uncovered,
      },
      excluded: {
        invalid: t.invalid,
        ignored: t.ignored,
        equivalent: t.equivalent,
        notRun: t.notRun,
      },
      tamper: {
        errors: tamper.filter((f) => f.severity === "error").length,
        warnings: tamper.filter((f) => f.severity === "warn").length,
      },
      exitCode: code,
      error,
    },
    files,
    skipped: input.scope.skipped.map((s) => ({ path: s.path, reason: s.reason })),
    unmutated: (input.generation?.files ?? [])
      .filter((f) => f.reason !== null)
      .map((f) => ({ path: f.path, reason: f.reason ?? "" })),
    notSampled: [...(plan?.notSampled ?? [])],
    mutants,
    tamper,
    timing: timingOf(input),
    notices: [
      // R-WD8: moves of base source (WF-W208, WF-W211), then the run's own notices.
      ...(input.scope.moves ?? []).map((move) => ({
        code: move.code ?? "WF-W208",
        message: json(moveNotice(move), 1000),
      })),
      ...(input.notices ?? []).map((n) => ({
        code: n.code,
        message: json(n.message, 1000),
      })),
    ],
  };
  return { report, exitCode: code, advisories };
}
