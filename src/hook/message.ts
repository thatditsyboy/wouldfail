/**
 * The hook's block `reason` (FR-52, 03 §2.2, SEC-55, PLAN §3.6.24 P8-W8): Phase 6's agent
 * reporter, `renderAgent`, with the hook's round and report path, so the agent reads the same
 * message as `wouldfail --format agent` (TC-HK-005). The interim copy this file held until the
 * Phase 6 merge (P8-17) is gone.
 */
import type { ReportV1 } from "../core/report-types.ts";
import { AGENT_BYTES, renderAgent } from "../report/index.ts";

export interface MessageOptions {
  readonly round: { readonly current: number; readonly max: number; readonly last?: boolean };
  /** Repo-relative report path, or null for the CLI hint. */
  readonly reportPath: string | null;
  /** Bytes kept free for the Stop's notices (`noticeReserve`), so the whole reason fits BT-16. */
  readonly reserveBytes?: number;
}

/** BT-16: the typical block reason stays within 3,500 bytes (PLAN §3.6.1). */
export const TYPICAL_BYTES = AGENT_BYTES;

/** The block reason for a measured or a cannot-measure report. Never says PASS for an error. */
export function renderHookMessage(report: ReportV1, options: MessageOptions): string {
  return renderAgent(report, {
    round: options.round,
    reportPath: options.reportPath,
    maxBytes: TYPICAL_BYTES - (options.reserveBytes ?? 0),
  }).trimEnd();
}
