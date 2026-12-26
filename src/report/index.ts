/**
 * Module: report
 * Responsibility: the report model and its reporters (json, pretty, markdown, agent). Pure: no fs
 * or process access.
 * May import: core, render, score (02 §5.2, enforced by scripts/check-boundaries.mjs).
 *
 * The one barrel file allowed (02 §5.4). The surfaces (cli, action, hook) may import `report` but
 * not `score`, so the few score functions they need are re-exported here:
 *
 *   const settings = reportSettings(analysis.config.values, context);
 *   if (scopeStops(analysis.scope)) { ...stop after scope and tamper (OQ-02)... }
 *   const { report, exitCode } = buildReport({ ...input });
 *   io.stdout(format === "json" ? renderJson(report) : renderPretty(report, { color }));
 */
export type { AnalysisFailureInput, CauseInput } from "../score/causes.ts";
export { scopeStops } from "../score/causes.ts";
export { gateExit, hookBlocks } from "../score/exit.ts";
export { type ReportSettings, reportSettings } from "../score/settings.ts";
export { AGENT_BYTES, type AgentOptions, BUDGET_STEPS, renderAgent } from "./agent.ts";
export type {
  ExecutionInput,
  GenerationInput,
  MutantOutcome,
  ReportInput,
} from "./input.ts";
export { renderJson } from "./json.ts";
export {
  advisoryBanner,
  isOwnStickyComment,
  type MarkdownOptions,
  renderMarkdown,
  STICKY_MARKER,
} from "./markdown.ts";
export { type BuiltReport, buildReport } from "./model.ts";
export { type PrettyOptions, renderPretty } from "./pretty.ts";
export type { TamperFindingInput } from "./tamper.ts";
export { whyCounted } from "./views.ts";
