/**
 * The two DX-4 parts of the PR comment (PLAN §3.6.31), kept out of `markdown.ts`:
 * - "Hand this to your agent": a collapsed block holding the `agent` reporter's message for the
 *   same report, inside one fence sized by the escape module, so a reviewer can paste it or mention
 *   their PR agent with it. The message is already escaped for the agent channel (SEC-55); the
 *   fence keeps it inert as markdown (SEC-10).
 * - Test stubs: one deterministic skeleton per survivor line in the runner's idiom (`stubs.ts`),
 *   shown in the "More" details, never in the 40 visible lines.
 */

import { isCountedAsMissed } from "../core/mutant-types.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { CAPS } from "../render/escape.ts";
import { codeSpan, fence } from "../render/escape-markdown.ts";
import { AGENT_BYTES, renderAgent } from "./agent.ts";
import { testStubs } from "./stubs.ts";
import type { LineRow } from "./views.ts";

export const AGENT_SUMMARY = "<details><summary>Hand this to your agent</summary>";
/** Stubs shown in the comment; the rest are counted. */
export const MAX_STUBS = 10;

/**
 * The collapsed agent block, or nothing when there is nothing to hand over: a pass, or a run that
 * could not measure. The agent message of an error carries the causes' runtime messages and
 * every failing test ID; a PR comment shows at most three IDs or the missing path as code
 * spans (SEC-18), and the job log carries the rest.
 */
export function agentBlock(report: ReportV1): string[] {
  if (["pass", "unmeasured"].includes(report.summary.verdict) || report.summary.error !== null) {
    return [];
  }
  // The same budgeted message the hook and `--format agent` give (BT-16, one code path).
  const message = renderAgent(report, { maxBytes: AGENT_BYTES }).trimEnd().split("\n");
  return [AGENT_SUMMARY, "", fence(message, "text"), "", "</details>"];
}

/** The "More" part with the test stubs, or null when no line survived. */
export function stubPart(
  report: ReportV1,
  rows: readonly LineRow[],
): { label: string; lines: string[] } | null {
  // "No test noticed" is not true of a break that gave no result (PE-62).
  const missed = rows.filter((r) => !isCountedAsMissed(r.top));
  if (missed.length === 0) {
    return null;
  }
  const stubs = testStubs(report, missed.slice(0, MAX_STUBS));
  const lines = stubs.flatMap((stub) => [
    `Test stub for ${codeSpan(stub.file, { max: CAPS.path })} (${stub.idiom}):`,
    "",
    fence(stub.lines, stub.language),
    "",
  ]);
  if (missed.length > MAX_STUBS) {
    lines.push(`…and ${missed.length - MAX_STUBS} more lines without a stub here`);
  }
  return { label: `${stubs.length} test stubs`, lines };
}
