/**
 * `wouldfail report-path` (R13, N-W21): where the local last report lives. Reports name no
 * absolute path (OQ-06), so they point here instead; this command prints the full path for
 * `cat "$(wouldfail report-path)"`. It reads and writes nothing.
 */
import { join } from "node:path";

/** `<git-dir>/wouldfail/last-report.json` (SEC-44, R13); a linked worktree has its own git dir. */
export function lastReportPath(gitDir: string): string {
  return join(gitDir, "wouldfail", "last-report.json");
}

export function renderReportPath(gitDir: string): string {
  return `${lastReportPath(gitDir)}\n`;
}
