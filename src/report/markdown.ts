/**
 * The `markdown` reporter (FR-53, FR-107, FR-121, 01 §6.6, 02 §2.12): exactly the sticky PR
 * comment. A pure function of report v1 and the Action context, so the report job can rebuild it
 * from the artifact alone (TC-REP-016).
 *
 * - The heading's first word after `wouldfail:` is the verdict word, before any emoji (FR-121). An
 *   error is NOT MEASURED with every cause, never PASS or a green circle (BT-7, R-PM4, P3B-5).
 * - At most 40 source lines outside `<details>` whatever the input (FR-107); the whole body is at
 *   most 60,000 characters, trimmed from the end of the details first (FR-53, SEC-12).
 * - Tamper before survivors; one survivor row per line, 10 visible (FR-62); likely-equivalent
 *   mutants counted, never in the survivors table (BT-3); floored and excluded files named
 *   (§3.6.3, R-WD6).
 * - Untrusted text only inside code spans (SEC-10); links only to head-SHA permalinks and the
 *   wouldfail docs (SEC-11); no raw test output (SEC-18; a cause names up to three failing test
 *   IDs or a missing path, as code spans); the SEC-62 banner for policy changes.
 */

import { isCountedAsMissed } from "../core/mutant-types.ts";
import type { ReportErrorDetail, ReportTamper, ReportV1 } from "../core/report-types.ts";
import { CAPS, length } from "../render/escape.ts";
import { codeSpan, locationCell, type PermalinkContext } from "../render/escape-markdown.ts";
import { formatScore } from "../score/score.ts";
import { agentBlock, stubPart } from "./markdown-agent.ts";
import {
  BANNER_TEXT,
  bannerFiles,
  catalogueHint,
  changedPaths,
  classWord,
  countedAsMissed,
  errorTitle,
  floorFiles,
  invalidCount,
  type LineRow,
  likelyEquivalent,
  lineRows,
  NOTHING_MEASURED,
  noResultCounts,
  partlyUnmeasured,
  quotableMessage,
  sortTamper,
  survivedText,
  unmeasuredFiles,
  type VerdictWord,
  verdictWord,
  whyCounted,
} from "./views.ts";

export const STICKY_MARKER = "<!-- wouldfail:sticky -->";

export interface MarkdownOptions {
  /** Head-SHA permalinks (Action context, FR-107). Without it every location is a code span. */
  readonly links?: PermalinkContext | null;
  /** The PR's changed files for the SEC-62 banner; default: every path the report names. */
  readonly changedFiles?: readonly string[];
  /** Start with the sticky marker (the comment); false for the job summary. Default true. */
  readonly sticky?: boolean;
  /** The head SHA the comment is for, recorded as `<!-- wouldfail:head <sha> -->` (P7-8). */
  readonly head?: string | null;
  /** The result is for an older head than the PR's current one (SEC-07). */
  readonly stale?: boolean;
  /** Findings dropped because their path is not in the PR (SEC-08). */
  readonly dropped?: number;
  /** The collapsed "Hand this to your agent" block (DX-4). Default true. */
  readonly agentPrompt?: boolean;
}

const DOCS = "https://github.com/thatditsyboy/wouldfail/blob/main/docs/";
const ISSUES = "https://github.com/thatditsyboy/wouldfail/issues/new/choose";
const EMOJI: Readonly<Record<VerdictWord, string>> = {
  PASS: "🟢",
  WARN: "🟡",
  FAIL: "🔴",
  "NOT MEASURED": "⚪",
  "NO BREAKS TO RUN": "⚪",
  "nothing to check": "⚪",
};
const VISIBLE_TAMPER = 5;
const VISIBLE_ROWS = 10;
const VISIBLE_FLOOR = 3;
const VISIBLE_CAUSES = 8;
/** FR-107 / BT-17: source lines outside `<details>`, the details' own two lines included. */
export const MAX_VISIBLE_LINES = 40;
const pct = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;
const span = (text: string, max: number = CAPS.path) => codeSpan(text, { max });
const cell = (text: string, max: number = CAPS.path) => codeSpan(text, { max, table: true });

/** One line naming the files with nothing measured; always visible (PE-28). */
function unmeasuredLine(report: ReportV1): string[] {
  const partly = partlyUnmeasured(report, (path) => span(path));
  if (partly !== null) {
    return [partly];
  }
  const files = unmeasuredFiles(report);
  if (files.length === 0) {
    return [];
  }
  const named = files
    .slice(0, VISIBLE_FLOOR)
    .map((f) => `${span(f.path)} (${f.reason})`)
    .join(", ");
  const rest = files.length - VISIBLE_FLOOR;
  return [`Nothing measured in: ${named}${rest > 0 ? ` and ${rest} more files` : ""}.`];
}

function heading(report: ReportV1): string {
  const word = verdictWord(report);
  const observe = report.run.mode === "observe" ? " (observe mode, not blocking)" : "";
  const { summary } = report;
  let tail = "";
  if (summary.error !== null) {
    const title = errorTitle(summary.error.code);
    tail = ` · ${span(summary.error.code, 16)}${title === null ? "" : ` ${title}`}`;
  } else if (word !== "nothing to check" && word !== "NO BREAKS TO RUN") {
    tail = ` · test strength ${formatScore(summary.caught, summary.scored)}`;
  }
  return `### wouldfail: ${word} ${EMOJI[word]}${tail}${observe}`;
}

function reason(report: ReportV1): string {
  const { summary, run } = report;
  const scoreDrives =
    summary.scoreVerdict === summary.verdict && summary.scored >= run.thresholds.minMutants;
  if (!scoreDrives && summary.verdict !== "pass" && summary.tamperVerdict === summary.verdict) {
    return "Tamper findings set this verdict.";
  }
  if (!scoreDrives && summary.verdict !== "pass" && summary.floorVerdict === summary.verdict) {
    return "A changed file had no break caught.";
  }
  if (summary.scored < run.thresholds.minMutants) {
    return `Fewer than ${run.thresholds.minMutants} scored breaks, so the score alone cannot fail this run.`;
  }
  switch (summary.scoreVerdict) {
    case "fail":
      return `Fails below ${pct(run.thresholds.failBelow)}.`;
    case "warn":
      return `Warns below ${pct(run.thresholds.warnBelow)}.`;
    case "pass":
      return `Passes at ${pct(run.thresholds.warnBelow)}.`;
    case "unmeasured":
      return NOTHING_MEASURED;
  }
}

function summaryLine(report: ReportV1): string {
  const { summary, run } = report;
  if (summary.error !== null) {
    return "This run did not measure the change; it is not a verdict on the tests.";
  }
  const parts =
    summary.scored === 0
      ? [
          summary.scoreVerdict === "unmeasured"
            ? NOTHING_MEASURED
            : "No changed line had a break to check.",
        ]
      : [
          `We made ${summary.scored} small breaks in the code this PR changed. Tests caught ${summary.caught}.`,
          reason(report),
        ];
  const counted = countedAsMissed(report);
  if (counted !== null) {
    parts.push(counted);
  }
  const equivalent = likelyEquivalent(report).length;
  if (equivalent > 0) {
    parts.push(`${equivalent} likely equivalent, not scored.`);
  }
  const invalid = invalidCount(report);
  if (invalid > 0) {
    parts.push(`${invalid} invalid, not scored.`);
  }
  const sampled = run.linesSampled;
  if (sampled !== null && sampled.mutated < sampled.total) {
    parts.push(`Sampled ${sampled.mutated} of ${sampled.total} changed lines.`);
  }
  return parts.join(" ");
}

/** At most this many failing test IDs in a cause line; the rest are in the job log. */
const CAUSE_TESTS = 3;

/**
 * What a cause line names so a maintainer can act (owner ruling on N-B6-1/4-ACT, 2026-12-22):
 * up to three failing test IDs, then "and N more in the job log", or the module or file the
 * first failure could not find. Both are PR-controlled text, shown only as code spans.
 */
function causeNames(d: ReportErrorDetail): string {
  if (d.failingTests.length > 0) {
    const ids = d.failingTests.slice(0, CAUSE_TESTS).map((id) => span(id, CAPS.path));
    const rest = d.failingTestCount - Math.min(d.failingTests.length, CAUSE_TESTS);
    const missing = missingPath(d.message);
    return ` Failing: ${ids.join(", ")}${rest > 0 ? `, and ${rest} more in the job log` : ""}.${missing === null ? "" : ` Missing: ${span(missing, CAPS.path)}.`}`;
  }
  const missing = missingPath(d.message);
  return missing === null ? "" : ` Missing: ${span(missing, CAPS.path)}.`;
}

/** The module or file a "first failure" line could not find, as the runner printed it. */
function missingPath(message: string): string | null {
  const first = /first failure: (.*)$/s.exec(message)?.[1] ?? "";
  return (
    /Cannot find (?:module|package) '([^']{1,4096})'/.exec(first)?.[1] ??
    /No module named '([^']{1,4096})'/.exec(first)?.[1] ??
    /ENOENT[^']*'([^']{1,4096})'/.exec(first)?.[1] ??
    null
  );
}

/** One bullet per cause, every cause named (OQ-01, P3B-5); no raw test output (SEC-18). */
function causeLines(report: ReportV1): string[] {
  const error = report.summary.error;
  if (error === null) {
    return [];
  }
  return error.details.map((d) => {
    const count =
      d.failingTestCount > 0
        ? ` (${d.failingTestCount} failing ${d.failingTestCount === 1 ? "test" : "tests"})`
        : "";
    const why = d.code === "WF-E307" ? noResultCounts(report) : "";
    const title = `${errorTitle(d.code) ?? "cannot measure"}${why}${count}`;
    const what = quotableMessage(d.code)
      ? `: ${span(d.message, CAPS.path)}.`
      : `.${causeNames(d)} Details are in the job log.`;
    // The catalogue's own fix line is trusted markdown; any other hint is shown as code.
    const fix = d.hint === catalogueHint(d.code) ? d.hint : span(d.hint, CAPS.message);
    return `- ${span(d.code, 16)} (${classWord(d.class)}) ${title}${what} Fix: ${fix}`;
  });
}

/** The visible causes; past VISIBLE_CAUSES the rest are named in the details. */
function visibleCauses(causes: readonly string[]): string[] {
  return causes.length <= VISIBLE_CAUSES
    ? [...causes]
    : [
        ...causes.slice(0, VISIBLE_CAUSES - 1),
        `- and ${causes.length - VISIBLE_CAUSES + 1} more causes (listed below)`,
      ];
}

const floorLine = (f: { floor: string; path: string; text: string }) =>
  `- File floor (${f.floor}): ${span(f.path)}: ${f.text}`;

function floorLines(report: ReportV1, shown: number): string[] {
  const floored = floorFiles(report);
  const lines = floored.slice(0, shown).map(floorLine);
  if (floored.length > shown) {
    const rest = floored.length - shown;
    lines.push(
      shown === 0
        ? `- ${rest} files below the floor (listed below)`
        : `- and ${rest} more files below the floor (listed below)`,
    );
  }
  return lines;
}

function tamperRow(f: ReportTamper, links: PermalinkContext | null): string {
  const where =
    f.file === ""
      ? "(run)"
      : f.span === "file" || f.line === 0
        ? cell(f.file)
        : locationCell(links, f.file, f.line, `${f.file}:${f.line}`);
  return `| ${f.severity} | ${cell(f.rule, 24)} | ${where} | ${cell(f.message, CAPS.path)} |`;
}

const TAMPER_HEAD = ["| Severity | Rule | Where | What |", "|---|---|---|---|"];
const ROW_HEAD = ["| Status | Where | Change | Tests that ran |", "|---|---|---|---|"];

function survivorRow(row: LineRow, links: PermalinkContext | null): string {
  const m = row.top;
  const before = m.lineText.original.trim() || m.original;
  const after = m.operator === "delete" ? "" : m.lineText.mutated.trim() || m.replacement;
  const change =
    after === ""
      ? `${cell(before, CAPS.line)} → (statement removed)`
      : `${cell(before, CAPS.line)} → ${cell(after, CAPS.line)}`;
  const more = row.mutants.length > 1 ? ` (+${row.mutants.length - 1} more)` : "";
  const first = m.tests[0];
  const counted = isCountedAsMissed(m);
  const ran = counted
    ? `counted as missed: ${whyCounted(m)}`
    : row.status === "uncovered" || first === undefined
      ? "*no test runs this line*"
      : `${cell(first, CAPS.name)}${m.tests.length > 1 ? ` +${m.tests.length - 1}` : ""}`;
  const where = locationCell(links, m.file, m.line, `${m.file}:${m.line}`);
  return `| ${counted ? "no result" : row.status} | ${where} | ${change}${more} | ${ran} |`;
}

/** Everything that was not measured, each with its reason (P2-W2, OQ-03, R-WD6). */
function notChecked(report: ReportV1): string[] {
  const out: string[] = [];
  for (const s of report.skipped) {
    // R-WD6 / TC-REP-056: the T08 finding about an excluded file is named next to it.
    const findings = report.tamper
      .filter((f) => f.file === s.path)
      .map((f) => ` · ${span(f.rule, 24)} ${f.severity}`)
      .join("");
    out.push(`- ${span(s.path)} excluded: ${span(s.reason, CAPS.name)}${findings}`);
  }
  for (const path of report.notSampled) {
    out.push(`- ${span(path)} not sampled: the cap was reached before this file got a break`);
  }
  const notSampled = new Set(report.notSampled);
  for (const u of report.unmutated.filter((x) => !notSampled.has(x.path))) {
    out.push(`- ${span(u.path)} no breaks: ${span(u.reason, CAPS.name)}`);
  }
  for (const f of report.files.filter((x) => x.unsampledLines.length > 0)) {
    out.push(`- ${span(f.path)} ${f.unsampledLines.length} changed line(s) not sampled`);
  }
  return out;
}

interface Hidden {
  readonly label: string;
  readonly lines: string[];
}

interface Shown {
  readonly rows: number;
  readonly floors: number;
}

function hiddenParts(
  report: ReportV1,
  rows: readonly LineRow[],
  links: PermalinkContext | null,
  shown: Shown,
) {
  const parts: Hidden[] = [];
  const causes = causeLines(report);
  if (causes.length > VISIBLE_CAUSES) {
    const rest = causes.slice(VISIBLE_CAUSES - 1);
    parts.push({ label: `${rest.length} more causes`, lines: rest });
  }
  const tamper = sortTamper(report.tamper).slice(VISIBLE_TAMPER);
  if (tamper.length > 0) {
    parts.push({
      label: `${tamper.length} more tamper findings`,
      lines: [...TAMPER_HEAD, ...tamper.map((f) => tamperRow(f, links))],
    });
  }
  const more = rows.slice(shown.rows);
  if (more.length > 0) {
    parts.push({
      label: `${more.length} more lines`,
      lines: [...ROW_HEAD, ...more.map((r) => survivorRow(r, links))],
    });
  }
  const stubs = stubPart(report, rows);
  if (stubs !== null) {
    parts.push(stubs);
  }
  const floored = floorFiles(report).slice(shown.floors);
  if (floored.length > 0) {
    parts.push({
      label: `${floored.length} ${shown.floors === 0 ? "" : "more "}files below the floor`,
      lines: floored.map(floorLine),
    });
  }
  const equivalent = likelyEquivalent(report);
  if (equivalent.length > 0) {
    parts.push({
      label: `${equivalent.length} likely equivalent`,
      lines: equivalent.map(
        (m) =>
          `- likely equivalent: ${span(`${m.file}:${m.line}`)} ${m.operator} ${span(m.statusReason ?? "", 40)}`,
      ),
    });
  }
  const unchecked = notChecked(report);
  if (unchecked.length > 0) {
    parts.push({ label: `${unchecked.length} not checked`, lines: unchecked });
  }
  return parts;
}

/**
 * `<details>` with the hidden rows, trimmed from the end to keep the comment under the cap; what
 * is cut is counted, never dropped silently (FR-53, SEC-12, R-WD6).
 */
function detailsBlock(parts: readonly Hidden[], budget: number): string[] {
  if (parts.length === 0) {
    return [];
  }
  const summary = `<details><summary>More: ${parts.map((p) => p.label).join(" · ")}</summary>`;
  const body = parts.flatMap((p, i) => (i === 0 ? p.lines : ["", ...p.lines]));
  const wrap = (kept: readonly string[], cut: number) => [
    summary,
    "",
    ...kept,
    ...(cut > 0 ? ["", `…and ${cut} more (see the job summary or the report artifact)`] : []),
    "",
    "</details>",
  ];
  const size = (lines: readonly string[]) => lines.reduce((n, line) => n + length(line) + 1, 0);
  const full = wrap(body, 0);
  if (size(full) <= budget) {
    return full;
  }
  // Keep the longest prefix that fits with the "and N more" line (linear, one pass).
  const reserve = size(wrap([], body.length));
  let used = reserve;
  let keep = 0;
  for (const line of body) {
    const next = used + length(line) + 1;
    if (next > budget) {
      break;
    }
    used = next;
    keep += 1;
  }
  return wrap(body.slice(0, keep), body.length - keep);
}

/** SEC-07 / SEC-08 notes, directly under the heading so a stale result never reads as current. */
function notes(options: MarkdownOptions, report: ReportV1): string[] {
  const out: string[] = [];
  if (options.stale === true) {
    const sha = report.run.range.head;
    out.push(
      `**Stale:** these results are for ${/^[0-9a-f]{7,40}$/.test(sha) ? span(sha.slice(0, 7), 8) : "an older commit"}, not the PR's current head.`,
    );
  }
  const dropped = options.dropped ?? 0;
  if (Number.isSafeInteger(dropped) && dropped > 0) {
    out.push(`${dropped} result(s) for files outside this PR were dropped.`);
  }
  // WF-W209 and other report notices: never a failure, always visible.
  for (const notice of report.notices.slice(0, 3)) {
    out.push(`**Notice** ${span(notice.code, 16)}: ${span(notice.message, CAPS.message)}`);
  }
  return out;
}

function bannerLine(files: readonly string[]): string[] {
  if (files.length === 0) {
    return [];
  }
  const shown = files
    .slice(0, 5)
    .map((f) => span(f))
    .join(", ");
  const more = files.length > 5 ? ` and ${files.length - 5} more` : "";
  return [`> **Advisory:** ${BANNER_TEXT} Changed: ${shown}${more}.`];
}

/** The SEC-62 banner lines for a change, for texts rendered without a report (the Action). */
export function advisoryBanner(
  changedFiles: readonly string[],
  tamper: ReadonlyArray<{ readonly rule: string; readonly file: string }> = [],
): string[] {
  return bannerLine(bannerFiles(changedFiles, tamper));
}

function footer(report: ReportV1): string {
  const r = report.run.range;
  const sha = (s: string) => (/^[0-9a-f]{7,40}$/.test(s) ? span(s.slice(0, 7), 8) : "");
  const range =
    r.input !== null
      ? span(r.input, CAPS.name)
      : `${span(r.defaultBranch ?? r.base.slice(0, 7), CAPS.name)}...${r.head === "WORKTREE" ? "working tree" : sha(r.head)}`;
  const seed = report.run.seed === null ? "" : ` · seed ${report.run.seed}`;
  const version = span(report.tool.version, 32);
  return `${range}${seed} · wouldfail ${version} · ${report.run.mode} · [What does this mean?](${DOCS}reading-the-report.md) · [False positive?](${DOCS}suppressing.md) · [Report an issue](${ISSUES})`;
}

function section(lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : [...lines, ""];
}

function visibleLines(
  report: ReportV1,
  options: MarkdownOptions,
  rows: readonly LineRow[],
  shown: Shown,
): string[] {
  const links = options.links ?? null;
  const tamper = sortTamper(report.tamper);
  const { uncovered } = report.summary.counts;
  const head = options.head ?? null;
  const rowsTitle = `**Not noticed: code was broken and no test failed (${survivedText(report)}, ${uncovered} on lines no test runs)**`;
  return [
    ...(options.sticky === false ? [] : [STICKY_MARKER]),
    ...(options.sticky !== false && head !== null && /^[0-9a-f]{40}$/.test(head)
      ? [`<!-- wouldfail:head ${head} -->`]
      : []),
    heading(report),
    "",
    ...section(notes(options, report)),
    summaryLine(report),
    "",
    ...section([...visibleCauses(causeLines(report)), ...floorLines(report, shown.floors)]),
    ...section(unmeasuredLine(report)),
    ...section(
      bannerLine(bannerFiles(options.changedFiles ?? changedPaths(report), report.tamper)),
    ),
    // Tamper findings are never moved out of sight (P6-W3).
    ...section(
      tamper.length === 0
        ? []
        : [
            `**Tampering (${tamper.length})**`,
            ...TAMPER_HEAD,
            ...tamper.slice(0, VISIBLE_TAMPER).map((f) => tamperRow(f, links)),
          ],
    ),
    ...section(
      rows.length === 0
        ? []
        : shown.rows === 0
          ? [`${rowsTitle} (listed below)`]
          : [
              rowsTitle,
              ...ROW_HEAD,
              ...rows.slice(0, shown.rows).map((r) => survivorRow(r, links)),
            ],
    ),
  ];
}

/**
 * The layout that keeps at most MAX_VISIBLE_LINES visible (FR-107, BT-17): survivor rows move into
 * the details first, then floor lines. The heading, the notes, the causes, the banner and the
 * tamper rows always stay visible.
 */
function layout(report: ReportV1, options: MarkdownOptions, rows: readonly LineRow[]) {
  const floors = floorFiles(report).length;
  let shown: Shown = {
    rows: Math.min(rows.length, VISIBLE_ROWS),
    floors: Math.min(floors, VISIBLE_FLOOR),
  };
  for (;;) {
    const visible = visibleLines(report, options, rows, shown);
    const parts = hiddenParts(report, rows, options.links ?? null, shown);
    // Each details block counts as its summary and closing lines plus the blank line after it.
    const agent = options.agentPrompt === false ? 0 : agentBlock(report).length > 0 ? 3 : 0;
    const count = visible.length + (parts.length > 0 ? 3 : 0) + agent + 1;
    if (count <= MAX_VISIBLE_LINES || (shown.rows === 0 && shown.floors === 0)) {
      return { visible, parts };
    }
    shown =
      shown.rows > 0
        ? { ...shown, rows: shown.rows - 1 }
        : { ...shown, floors: Math.max(0, shown.floors - 1) };
  }
}

export function renderMarkdown(report: ReportV1, options: MarkdownOptions = {}): string {
  const { visible, parts } = layout(report, options, lineRows(report));
  const tail = footer(report);
  const agent = options.agentPrompt === false ? [] : agentBlock(report);
  // Visible part, the agent block, the blank lines after the blocks, the footer and the final
  // newline: what is left is the budget for the "More" details (FR-53).
  const fixed = [...visible, ...section(agent)];
  const used = fixed.reduce((n, line) => n + length(line) + 1, length(tail) + 2);
  const details = detailsBlock(parts, CAPS.comment - used);
  return `${[...visible, ...section(details), ...section(agent), tail].join("\n")}\n`;
}

/**
 * SEC-16: the bot edits a comment only when the body starts with the marker and the author is the
 * token's own identity; an attacker's comment that starts with the marker is never touched.
 */
export function isOwnStickyComment(
  comment: { readonly body: string; readonly authorLogin: string },
  tokenLogin: string,
): boolean {
  return comment.body.startsWith(STICKY_MARKER) && comment.authorLogin === tokenLogin;
}
