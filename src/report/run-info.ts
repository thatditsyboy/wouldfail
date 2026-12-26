/**
 * `run` in the report (02 §3.1 as amended): settings, environment and sampling facts, built in
 * schema key order. Names, never paths, for the interpreters (OQ-06).
 */
import type { UncoveredLine } from "../core/mutant-types.ts";
import {
  LINE_SKIP_REASONS,
  type LineSkipReason,
  type ReportMutant,
  type ReportRun,
} from "../core/report-types.ts";
import { cap, sanitize } from "../render/escape.ts";
import type { GenerationInput, ReportInput } from "./input.ts";

export const json = (text: string, max: number) => cap(sanitize(text, "json"), max);
/** OQ-06: a name and version, never a path. */
const nameOnly = (text: string) => json(text.replace(/^.*[/\\]/, ""), 256);

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `run.changedTests`, sorted by (file, id); IDs are sanitised like `coveringTests`. */
function changedTestsOf(input: ReportInput): ReportRun["changedTests"] {
  return [...(input.changedTests ?? [])]
    .sort((a, b) => (a.file === b.file ? cmp(a.id, b.id) : cmp(a.file, b.file)))
    .map((t) => ({
      id: json(t.id, 1024),
      file: json(t.file, 4096),
      change: t.change,
      pattern: json(t.pattern, 2048),
    }));
}

export function skippedLinesOf(uncovered: readonly UncoveredLine[]) {
  return uncovered
    .filter((u): u is UncoveredLine & { reason: LineSkipReason } => u.reason !== "no-mutable-code")
    .map((u) => ({ line: u.line, reason: u.reason }))
    .sort((a, b) => a.line - b.line);
}

export function linesSkipped(generation: GenerationInput | null): Record<LineSkipReason, number> {
  const out = Object.fromEntries(LINE_SKIP_REASONS.map((r) => [r, 0])) as Record<
    LineSkipReason,
    number
  >;
  for (const file of generation?.files ?? []) {
    for (const u of skippedLinesOf(file.uncovered)) {
      out[u.reason] += 1;
    }
  }
  return out;
}

export function runOf(
  input: ReportInput,
  mutants: readonly ReportMutant[],
  stopped: boolean,
): ReportRun {
  const plan = input.generation?.plan ?? null;
  const env = input.environment;
  return {
    range: {
      input: input.range.input === null ? null : json(input.range.input, 512),
      kind: input.range.kind,
      base: input.range.base,
      head: input.range.head,
      defaultBranch:
        input.range.defaultBranch === null ? null : json(input.range.defaultBranch, 256),
    },
    mode: input.settings.mode,
    failOn: input.settings.failOn,
    failOnUnmeasured: input.settings.failOnUnmeasured,
    context: input.context,
    policySource: input.policySource,
    seed: plan?.seed ?? null,
    thresholds: {
      warnBelow: input.settings.thresholds.warnBelow,
      failBelow: input.settings.thresholds.failBelow,
      minMutants: input.settings.thresholds.minMutants,
      fileFloor: input.settings.thresholds.fileFloor,
    },
    caps: {
      maxMutants: input.settings.caps.maxMutants,
      maxMutantsPerLine: input.settings.caps.maxMutantsPerLine,
      budgetSec: input.settings.caps.budgetSec,
    },
    concurrency: input.concurrency,
    packages: [...env.packages]
      .sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0))
      .map((p) => ({
        root: p.root,
        runner: p.runner,
        runnerVersion: p.runnerVersion,
        selection: p.selection,
      })),
    node: nameOnly(env.node),
    python: env.python === null ? null : nameOnly(env.python),
    pythonVersion: env.pythonVersion,
    platform: env.platform,
    candidates: plan?.candidates ?? 0,
    sampled: plan?.sampled ?? false,
    incomplete: mutants.some((m) => m.status === "not-run"),
    canaries: {
      count: input.execution?.canaries.count ?? input.canaries?.count ?? 0,
      passed: input.execution?.canaries.passed ?? input.canaries?.passed ?? 0,
    },
    anomalies: input.execution?.anomalies ?? 0,
    staleEquivalents: [...(plan?.staleEquivalents ?? [])],
    linesSampled:
      plan === null ? null : { mutated: plan.linesSampled.mutated, total: plan.linesSampled.total },
    filesSampled:
      plan === null ? null : { sampled: plan.filesSampled.sampled, total: plan.filesSampled.total },
    linesSkipped: linesSkipped(input.generation),
    notRunReason: stopped ? "cannot-measure" : null,
    startedAt: input.startedAt,
    noBail: input.noBail === true,
    changedTests: changedTestsOf(input),
    nonce: null,
  };
}
