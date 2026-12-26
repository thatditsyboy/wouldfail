/**
 * Badge semantics (01 §6.8, FR-67, FR-110, D12, SEC-50, SEC-51, M-20, OQ-17).
 *
 * - `history.json` = `{"schemaVersion":1,"entries":[{sha,date,caught,scored}]}`, at most 20
 *   entries, newest last, read from at most 64 KiB. Anything else (unknown keys, `caught >
 *   scored`, a bad SHA or date, too many entries) is discarded with a notice and history restarts.
 * - A push is appended only when its run scored at least one mutant and was not an error (a
 *   canary failure is an error, FR-28). `sha` and `date` come from the trusted event and the run
 *   clock, never from the artifact (TC-BDG-015).
 * - `badge.json` has exactly `schemaVersion`, `label`, `message`, `color`: `message` is `<int>%`,
 *   `n/a` (Σscored < 20) or `unknown` (the artifact's thresholds were out of schema, OQ-17);
 *   colours come from the artifact's validated `run.thresholds`, comparing the exact fraction.
 */
import type { ReportV1 } from "../core/report-types.ts";

export const MAX_HISTORY = 20;
export const MAX_HISTORY_BYTES = 64 * 1024;
export const MIN_WINDOW_SCORED = 20;

export interface HistoryEntry {
  readonly sha: string;
  readonly date: string;
  readonly caught: number;
  readonly scored: number;
}

export interface History {
  readonly schemaVersion: 1;
  readonly entries: readonly HistoryEntry[];
}

export type BadgeColor = "brightgreen" | "yellow" | "red" | "lightgrey";

export interface Badge {
  readonly schemaVersion: 1;
  readonly label: "test strength";
  readonly message: string;
  readonly color: BadgeColor;
}

export interface Thresholds {
  readonly warnBelow: number;
  readonly failBelow: number;
}

const SHA = /^[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}

/** A valid history from raw bytes, or null (caller resets with a notice). */
export function parseHistory(bytes: Buffer): History | null {
  if (bytes.length > MAX_HISTORY_BYTES) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!exactKeys(value, ["schemaVersion", "entries"]) || value["schemaVersion"] !== 1) {
    return null;
  }
  const entries = value["entries"];
  if (!Array.isArray(entries) || entries.length > MAX_HISTORY) {
    return null;
  }
  const out: HistoryEntry[] = [];
  for (const entry of entries) {
    if (!exactKeys(entry, ["sha", "date", "caught", "scored"])) {
      return null;
    }
    const { sha, date, caught, scored } = entry;
    if (
      typeof sha !== "string" ||
      !SHA.test(sha) ||
      typeof date !== "string" ||
      !DATE.test(date) ||
      !isCount(caught) ||
      !isCount(scored) ||
      caught > scored
    ) {
      return null;
    }
    out.push({ sha, date, caught, scored });
  }
  return { schemaVersion: 1, entries: out };
}

/** Thresholds the badge may use: in [0, 1] with failBelow ≤ warnBelow, or null (OQ-17). */
export function validThresholds(report: ReportV1): Thresholds | null {
  const { warnBelow, failBelow } = report.run.thresholds;
  const ok = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
  return ok(warnBelow) && ok(failBelow) && failBelow <= warnBelow ? { warnBelow, failBelow } : null;
}

/** Whether this run's result belongs in the history (FR-67, FR-28). */
export function appendable(report: ReportV1): boolean {
  return (
    report.summary.verdict !== "error" && report.summary.error === null && report.summary.scored > 0
  );
}

export function append(history: History, entry: HistoryEntry): History {
  return { schemaVersion: 1, entries: [...history.entries, entry].slice(-MAX_HISTORY) };
}

/** The badge for a window (mutant-weighted, TC-BDG-006). */
export function badgeFor(history: History, thresholds: Thresholds | null): Badge {
  if (thresholds === null) {
    return { schemaVersion: 1, label: "test strength", message: "unknown", color: "lightgrey" };
  }
  const caught = history.entries.reduce((n, e) => n + e.caught, 0);
  const scored = history.entries.reduce((n, e) => n + e.scored, 0);
  if (scored < MIN_WINDOW_SCORED) {
    return { schemaVersion: 1, label: "test strength", message: "n/a", color: "lightgrey" };
  }
  const fraction = caught / scored;
  const color: BadgeColor =
    fraction >= thresholds.warnBelow
      ? "brightgreen"
      : fraction >= thresholds.failBelow
        ? "yellow"
        : "red";
  return {
    schemaVersion: 1,
    label: "test strength",
    message: `${Math.floor((100 * caught) / scored)}%`,
    color,
  };
}

/** PE-28: the latest push gave nothing to measure. The history keeps its entries. */
export const NO_BREAKS_BADGE: Badge = {
  schemaVersion: 1,
  label: "test strength",
  message: "no breaks to run",
  color: "lightgrey",
};

/** Deterministic file bytes (2-space JSON, trailing newline). */
export function fileText(value: History | Badge): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** SEC-53 branch-name rules; the default-branch and protection checks need the API. */
export function badgeBranchProblem(branch: string, defaultBranch: string | null): string | null {
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) {
    return "may use only letters, digits, `.`, `_`, `/` and `-` (at most 100)";
  }
  const parts = branch.split("/");
  if (
    parts.some(
      (p) => p === "" || p === "." || p === ".." || p.startsWith(".") || p.endsWith(".lock"),
    ) ||
    branch.startsWith("-")
  ) {
    return "is not a safe branch name";
  }
  if (branch.toLowerCase().includes(".github")) {
    return "may not contain `.github`";
  }
  if (defaultBranch !== null && branch === defaultBranch) {
    return "is the default branch";
  }
  // gh-pages serves a site: a badge commit would replace it (M3).
  if (["main", "master", "HEAD", "gh-pages"].includes(branch)) {
    return "is a reserved branch name";
  }
  return null;
}
