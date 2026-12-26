/**
 * The redaction boundary of the report model (TC-SEC-124, SEC-41, NFR-15). `buildReport` passes
 * its input through `redactInput` before it caps, sanitises or splits any string, so a secret is
 * never cut in half first (a half no longer matches its pattern). Every free-text field that
 * comes from the repository, the test runner or the environment is listed in `REDACTED_INPUT`;
 * the fields left alone are structural (codes, enums, numbers, SHAs, repository paths) and named,
 * with the reason, in `NOT_REDACTED_REPORT_FIELDS`. The raw values stay where the run keeps them,
 * for test selection and re-runs; only the report sees redacted ones.
 *
 * Two IDs that become identical once redacted stay two entries: counts never shrink. For that
 * reason the cause's `failingTests` are redacted one by one where the report entry is made.
 */
import type { MutantRecord } from "../core/mutant-types.ts";
import type { MutantOutcome, ReportInput } from "./input.ts";

export type Redact = (text: string) => string;

const each = (redact: Redact, items: readonly string[]) => items.map((t) => redact(t));
const maybe = (redact: Redact, text: string | null) => (text === null ? null : redact(text));

function mutant(redact: Redact, m: MutantRecord): MutantRecord {
  return {
    ...m,
    function: redact(m.function),
    original: redact(m.original),
    replacement: redact(m.replacement),
    lineText: { original: redact(m.lineText.original), mutated: redact(m.lineText.mutated) },
    statusReason: maybe(redact, m.statusReason),
  };
}

function outcome(redact: Redact, o: MutantOutcome): MutantOutcome {
  return {
    ...o,
    statusReason: maybe(redact, o.statusReason),
    tests: each(redact, o.tests),
    coveringTests: each(redact, o.coveringTests),
    killedBy: maybe(redact, o.killedBy),
    failureMessage: maybe(redact, o.failureMessage),
    ...(o.failingTests == null ? {} : { failingTests: each(redact, o.failingTests) }),
  };
}

/** The input with every free-text field redacted, before any cap or sanitising. */
export function redactInput(input: ReportInput): ReportInput {
  const redact = input.redact;
  if (redact === undefined) {
    return input;
  }
  const plan = input.generation?.plan ?? null;
  return {
    ...input,
    range: {
      ...input.range,
      input: maybe(redact, input.range.input),
      defaultBranch: maybe(redact, input.range.defaultBranch),
    },
    generation:
      input.generation === null || plan === null
        ? input.generation
        : {
            ...input.generation,
            plan: {
              ...plan,
              mutants: plan.mutants.map((m) => mutant(redact, m)),
              ...(plan.reserve === undefined
                ? {}
                : { reserve: plan.reserve.map((m) => mutant(redact, m)) }),
            },
            parseErrors: input.generation.parseErrors.map((e) => ({
              ...e,
              message: redact(e.message),
            })),
          },
    execution:
      input.execution === null
        ? null
        : {
            ...input.execution,
            outcomes: new Map(
              [...input.execution.outcomes].map(([id, o]) => [id, outcome(redact, o)]),
            ),
          },
    ...(input.analysisFailures === undefined
      ? {}
      : {
          analysisFailures: input.analysisFailures.map((f) => ({
            ...f,
            message: redact(f.message),
          })),
        }),
    tamper: input.tamper.map((f) => ({
      ...f,
      message: redact(f.message),
      evidence: redact(f.evidence),
      fix: redact(f.fix),
    })),
    ...(input.changedTests === undefined
      ? {}
      : {
          changedTests: input.changedTests.map((t) => ({
            ...t,
            id: redact(t.id),
            pattern: redact(t.pattern),
          })),
        }),
    errors: input.errors.map((e) => ({
      ...e,
      message: redact(e.message),
      ...(e.hint === undefined ? {} : { hint: redact(e.hint) }),
      // `failingTests` stay raw here: causes.ts deduplicates them, then errorOf redacts each
      // one, so IDs that only redaction makes equal are never merged.
    })),
    ...(input.notices === undefined
      ? {}
      : { notices: input.notices.map((n) => ({ ...n, message: redact(n.message) })) }),
  };
}

/**
 * Report string fields that are not redacted, and why. TC-SEC-124: every string field of the
 * report schema is either produced from a redacted input field or listed here; a new field on
 * neither list fails the test. `skipped[].reason` and `unmutated[].reason` must never hold free
 * text (runner output, test IDs, messages): they are not redacted.
 */
export const NOT_REDACTED_REPORT_FIELDS: Readonly<Record<string, string>> = {
  "tool.version": "wouldfail's own version",
  "run.range.base": "a commit SHA",
  "run.range.head": "a commit SHA or WORKTREE",
  "run.packages[].root": "a repository path, joined against the PR's file list",
  "run.packages[].runnerVersion": "the runner package's version field, parsed as a version",
  "run.node": "the Node name and version wouldfail runs on",
  "run.python": "the interpreter's file name, no directory (OQ-06)",
  "run.pythonVersion": "the interpreter's parsed version",
  "run.platform": "process.platform and process.arch",
  "run.staleEquivalents[]": "fingerprints from the base-ref config: path, operator and a hash",
  "run.startedAt": "an ISO time",
  "run.changedTests[].file": "a repository path",
  "run.nonce": "wouldfail's own nonce",
  "summary.error.code": "a catalogue code",
  "summary.error.causes[]": "catalogue codes",
  "summary.error.details[].code": "a catalogue code",
  "files[].path": "a repository path, joined against the PR's file list",
  "files[].floorReason": "a closed set (P6-W1)",
  "files[].noMutantReason": "lower-case words wouldfail writes",
  "skipped[].path": "a repository path",
  "skipped[].reason": "a closed set",
  "unmutated[].path": "a repository path",
  "unmutated[].reason": "lower-case words wouldfail writes",
  "notSampled[]": "repository paths",
  "mutants[].id": "wouldfail's mutant id",
  "mutants[].fingerprint": "path, operator and a hash",
  "mutants[].file": "a repository path, joined against the PR's file list",
  "mutants[].package": "a repository path",
  "mutants[].duplicateOf": "wouldfail's mutant id",
  "tamper[].rule": "a rule id",
  "tamper[].file": "a repository path, joined against the PR's file list",
  "notices[].code": "a catalogue code",
};
