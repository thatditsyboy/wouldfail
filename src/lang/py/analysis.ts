/**
 * PLAN §3.6.10 P4-W1: no silent analysis skips. A changed source file the Python front end
 * cannot analyse is cannot-measure (WF-E322, exit 3), never a verdict-neutral `skipped`.
 *
 * - The change introduced the trigger (the base version analysed, or the file is new): class
 *   `repo`, plus a T08 error when the file was source at base (as R-WD6).
 * - The base already failed the same way, with the same reason: class `internal` (wouldfail
 *   cannot read code the project already had; not something this change did). The Action gates
 *   this one case like an environment error (P2-W8 under P7-19), so "the same way" is strict: a
 *   base that failed for another reason (a head crash against a base timeout) is class `repo`,
 *   which fails a gate closed (Phase 7 delta review d-m2).
 * - A genuine syntax error at head is always class `repo`.
 *
 * Phase 3 analyses the base blob when the head fails and puts the class in `summary.error`.
 */
import type { ScopeFinding } from "../../core/types.ts";
import type { HelperFailure } from "./helper.ts";
import type { PyFileSkip } from "./protocol.ts";

export type AnalysisFailure = PyFileSkip | HelperFailure;

export interface AnalysisVerdict {
  readonly code: "WF-E322";
  readonly errorClass: "repo" | "internal";
  readonly reason: AnalysisFailure;
  readonly finding: ScopeFinding | null;
}

export function classifyAnalysisFailure(input: {
  /** Repo-relative path of the changed file. */
  readonly path: string;
  readonly head: AnalysisFailure;
  /** The base version: analysed fine, absent (a new file), or failed itself. */
  readonly base: "ok" | "absent" | AnalysisFailure;
  readonly sourceAtBase: boolean;
}): AnalysisVerdict {
  const introduced = input.base === "ok" || input.base === "absent";
  const sameWay = !introduced && input.base === input.head;
  const repo = !sameWay || input.head === "parse-error";
  const finding: ScopeFinding | null =
    input.sourceAtBase && input.base === "ok"
      ? {
          rule: "T08",
          severity: "error",
          file: input.path,
          path: input.path,
          line: 0,
          span: "file",
          message: `this change makes ${input.path} impossible to analyse (${input.head})`,
        }
      : null;
  return {
    code: "WF-E322",
    errorClass: repo ? "repo" : "internal",
    reason: input.head,
    finding,
  };
}
