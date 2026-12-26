/**
 * The tamper engine (02 §2.10): every rule over one change, then severity overrides from policy,
 * dedupe, sort and the tamper verdict. Static only: nothing from the repository is executed, and
 * every read goes through the input's ports. Rules are pure functions of the rule context.
 */
import { appendAll } from "../core/arrays.ts";
import type { SkipReason, TamperResult, TamperSkippedFile } from "../core/types.ts";
import { changedTests } from "./changed-tests.ts";
import { makeContext, type RuleContext } from "./context.ts";
import { matchEntities } from "./entities.ts";
import { Files, langOf } from "./files.ts";
import { mergeScopeFindings } from "./merge.ts";
import { t02, t03, t04, t05, t06 } from "./rules-assertions.ts";
import { t01 } from "./rules-markers.ts";
import { t07 } from "./rules-mocks.ts";
import { t10 } from "./rules-removed.ts";
import { t09, t11, t12 } from "./rules-text.ts";
import { applySeverity, dedupe, sortFindings, tamperVerdict } from "./severity.ts";
import { t06Rewritten } from "./snapshots.ts";
import { type T08Extras, t08 } from "./t08/t08.ts";
import type { RawFinding, TamperInput } from "./types.ts";

type Rule = (ctx: RuleContext) => RawFinding[];

const RULES: readonly Rule[] = [
  t01,
  t02,
  t03,
  t04,
  t05,
  t06,
  t06Rewritten,
  t07,
  t09,
  t10,
  t11,
  t12,
];

function prefetch(files: Files, input: TamperInput): void {
  const wanted: Array<{ side: "base" | "head"; path: string }> = [];
  for (const change of input.changes) {
    if (
      langOf(change.path) !== "py" &&
      (change.oldPath === null || langOf(change.oldPath) !== "py")
    ) {
      continue;
    }
    const base = files.basePath(change);
    if (base !== null) {
      wanted.push({ side: "base", path: base });
    }
    if (change.status !== "deleted") {
      wanted.push({ side: "head", path: change.path });
    }
  }
  if (wanted.length > 0) {
    files.prefetchPython(wanted);
  }
}

const SKIP_REASONS: Readonly<Record<string, SkipReason>> = {
  "parse-error": "parse-error",
  encoding: "encoding",
  "too-large": "too-large",
  unavailable: "unsupported-language",
};

function skippedOf(files: Files): TamperSkippedFile[] {
  const of = (
    side: "head" | "base",
    map: ReadonlyMap<string, { reason: string; detail: string }>,
  ) =>
    [...map].map(([path, s]) => ({
      path,
      reason: SKIP_REASONS[s.reason] ?? "parse-error",
      side,
      detail: s.detail,
    }));
  return [...of("head", files.skipped()), ...of("base", files.skippedBase())];
}

export function runTamper(input: TamperInput): TamperResult {
  const files = new Files(input);
  prefetch(files, input);
  const matching = matchEntities(
    files,
    input.changes.filter((c) => c.role === "test"),
  );
  const ctx = makeContext(files, matching);
  const raw: RawFinding[] = [...mergeScopeFindings(ctx)];
  for (const rule of RULES) {
    appendAll(raw, rule(ctx));
  }
  const extras: T08Extras = t08(ctx);
  appendAll(raw, extras.findings);
  const findings = sortFindings(dedupe(applySeverity(raw, input.policy)));
  return {
    findings,
    verdict: tamperVerdict(findings),
    skipped: skippedOf(files),
    policyFiles: extras.policyFiles,
    runnerInputs: extras.runnerInputs,
    changedTests: changedTests(matching),
  };
}
