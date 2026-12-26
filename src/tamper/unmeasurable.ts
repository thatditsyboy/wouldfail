/**
 * `T08.unmeasurable` (R-PM4): the finding for an error the change caused. Phase 3 detects the
 * error (no runner, unsupported runner or interpreter version, interpreter missing, seed over the
 * cap) and calls {@link classifyByCause} with the tamper result's runner inputs. When the change
 * altered an input of that error, the error is class `repo` and this finding names the change;
 * otherwise it stays an environment error the change did not cause.
 */
import type { RunnerInputChange, TamperFinding } from "../core/types.ts";
import { FIXES } from "./fixes.ts";

/** Error codes whose cause can be the change's own runner or interpreter inputs. */
const INPUT_SENSITIVE: Readonly<Record<string, RegExp>> = {
  "WF-E303": /vitest|jest|mocha|ava|engines|nvmrc|node-version|tool-versions|pytest/,
  "WF-E304":
    /vitest|jest|mocha|ava|typescript|engines|nvmrc|node-version|tool-versions|python|pytest/,
  "WF-E305": /python|pytest|tool-versions/,
  // WF-E326: the change moved the interpreter floor (`.python-version`, `requires-python`).
  "WF-E326": /python|tool-versions/,
};

export interface CauseSignal {
  /** The environment-class error Phase 3 hit. */
  readonly code: string;
  readonly message: string;
  /** For `WF-E308`: the seed size or file count was over the cap at head but not at base. */
  readonly overCapOnlyAtHead?: boolean;
}

export interface CauseVerdict {
  readonly errorClass: "repo" | "environment";
  readonly finding: TamperFinding | null;
}

export function classifyByCause(
  signal: CauseSignal,
  inputs: readonly RunnerInputChange[],
): CauseVerdict {
  if (signal.code === "WF-E308" && signal.overCapOnlyAtHead === true) {
    return {
      errorClass: "repo",
      finding: unmeasurable(
        ".",
        0,
        `${signal.code}: the change grows the files to copy past the sandbox cap (${signal.message})`,
        "seed size",
      ),
    };
  }
  const pattern = INPUT_SENSITIVE[signal.code];
  const cause = pattern === undefined ? undefined : inputs.find((i) => pattern.test(i.key));
  if (cause === undefined) {
    return { errorClass: "environment", finding: null };
  }
  const change = `${cause.key}: ${cause.before ?? "unset"} → ${cause.after ?? "removed"}`;
  return {
    errorClass: "repo",
    finding: unmeasurable(
      cause.file,
      cause.line,
      `${signal.code} is caused by this change to ${cause.key} (${signal.message})`,
      change,
    ),
  };
}

function unmeasurable(
  file: string,
  line: number,
  message: string,
  evidence: string,
): TamperFinding {
  return {
    rule: "T08.unmeasurable",
    severity: "error",
    file,
    line,
    baseLine: null,
    message,
    evidence,
    fix: FIXES["T08.unmeasurable"] ?? "",
  };
}
