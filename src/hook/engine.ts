/**
 * The engine path of the hook: the same check `wouldfail run` and the Action use (core/check.ts),
 * in hook context. Imported lazily, so a no-op or cached Stop never loads it (PLAN §3.6.3).
 *
 * Nothing from the command line reaches it (R-WD2, M7): no range, no `--config`, no
 * `--policy-from`, no policy flag. The base and the policy come from the default branch,
 * remote-tracking first; hook caps apply (`hook.maxMutants` 25, `hook.budget` 120, TC-HK-004),
 * and the whole run, baseline included, ends by the harness timeout minus 15 s (M14).
 */
import { tmpdir } from "node:os";
import { type CheckOutcome, checkScopeStop, runCheck } from "../core/check.ts";
import { toWouldfailError, type WouldfailError } from "../core/errors.ts";
import { nodeTreeFs } from "../core/fs-port.ts";
import type { Logger } from "../core/log.ts";
import { analyzeScope, spawnSyncPort } from "../core/pipeline.ts";
import type { ReportV1, Verdict } from "../core/report-types.ts";
import { hookBlocks } from "../report/index.ts";
import { type MessageOptions, renderHookMessage as renderMessage } from "./message.ts";

/** Claude Code and Codex hook timeout set by every snippet (03 A6). */
export const HARNESS_TIMEOUT_SEC = 180;
/** Premortem M14: the decision is written before `min(budget, harness timeout - 15 s)`. */
export const MAX_HOOK_BUDGET_SEC = HARNESS_TIMEOUT_SEC - 15;

export type EngineResult =
  | { readonly kind: "report"; readonly report: ReportV1 }
  | { readonly kind: "error"; readonly error: WouldfailError }
  | { readonly kind: "interrupted" };

export interface EngineInput {
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
  readonly monotonic: () => number;
  readonly started: number;
  readonly startedAt: string;
  readonly warn: (text: string) => void;
  /** The `hook.blockOn` the hook applies: P4-D15 compares that exact block decision. */
  readonly blockOn: "warn" | "fail";
  readonly onInterrupt?: (stop: () => void) => void;
  readonly fault?: "touch-user-tree" | "mid-mutant" | null;
}

/**
 * The block reason, rendered from this module so the agent reporter loads with the engine and
 * never on a no-op or cached Stop (TC-HK-045).
 */
/** The hook's block test (one definition, src/score/exit.ts), loaded with the engine. */
export function blocks(verdict: Verdict, blockOn: "warn" | "fail"): boolean {
  return hookBlocks(verdict, blockOn) === "block";
}

export function renderHookMessage(report: ReportV1, options: MessageOptions): string {
  return renderMessage(report, options);
}

export async function runEngine(input: EngineInput): Promise<EngineResult> {
  try {
    const analysis = analyzeScope(
      {
        cwd: input.root,
        range: null,
        context: "hook",
        flags: new Map(),
        configPath: null,
        policyFrom: null,
        noStrictBaseline: false,
      },
      { fs: nodeTreeFs, logger: input.logger, env: input.env },
    );
    const scopeMs = Math.round(input.monotonic() - input.started);
    const options = {
      context: "hook" as const,
      noBail: false,
      noStrictBaseline: false,
      keepSandbox: false,
      isolateHome: null,
      maxBudgetSec: MAX_HOOK_BUDGET_SEC,
      decision: (verdict: Verdict) => hookBlocks(verdict, input.blockOn),
    };
    const deps = {
      fs: nodeTreeFs,
      proc: spawnSyncPort,
      logger: input.logger,
      env: input.env,
      tmp: nodeTreeFs.realpath(tmpdir()) ?? tmpdir(),
      monotonic: input.monotonic,
      started: input.started,
      startedAt: input.startedAt,
      warn: input.warn,
      ...(input.onInterrupt === undefined ? {} : { onInterrupt: input.onInterrupt }),
      ...(input.fault === undefined || input.fault === null ? {} : { fault: input.fault }),
    };
    const outcome: CheckOutcome =
      checkScopeStop(analysis, options, deps, scopeMs) ??
      (await runCheck(analysis, options, deps, scopeMs));
    return outcome.kind === "interrupted" ? outcome : { kind: "report", report: outcome.report };
  } catch (error: unknown) {
    return { kind: "error", error: toWouldfailError(error) };
  }
}
