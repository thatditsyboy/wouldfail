/**
 * The `pretty` reporter (FR-50, 01 §6.5, 02 §2.12): a pure function of the report.
 *
 * - The verdict is always a word (FR-123): PASS, WARN, FAIL, or NOT MEASURED for an error. An
 *   error never prints PASS or a check mark, and names every cause with its fix line (OQ-01,
 *   BT-7, R-PM4).
 * - Tamper findings come before survivors; each row carries its severity word.
 * - Every changed source file that was not measured is listed with its reason: floor files,
 *   unmutated and unsampled files, unsampled lines (P2-W2, M5), excluded files.
 * - Untrusted text goes through `render/escape` (SEC-13, SEC-14); colour only wraps sanitised
 *   text and only when the caller enables it. No `\r`, no cursor movement: safe on a non-TTY.
 * - The last line is the verdict recap (W-28). Every survivor and tamper row starts with its
 *   status or severity word, so nothing rests on colour or a glyph (FR-123).
 * - With a width (FR-104, `COLUMNS`, at least 60), every line fits: code is cut with `…` at a
 *   token boundary and the location is kept whole; ` · ` lists wrap. No line starts with a
 *   workflow command (SEC-15).
 */

import { isCountedAsMissed } from "../core/mutant-types.ts";
import type { ReportMutant, ReportTamper, ReportV1, ScoreVerdict } from "../core/report-types.ts";
import { painter, type Tone } from "../render/ansi.ts";
import { CAPS, charColumns, columns, escapeText, neutralizeCommands } from "../render/escape.ts";
import { formatScore } from "../score/score.ts";
import {
  classWord,
  codeWord,
  countedAsMissed,
  floorText,
  NOTHING_MEASURED,
  partlyUnmeasured,
  survivedText,
  unmeasuredFiles,
  wasSelected,
  whyCounted,
} from "./views.ts";

export interface PrettyOptions {
  /** ANSI colour; the CLI decides it from NO_COLOR, FORCE_COLOR and the TTY. */
  readonly color: boolean;
  /** Terminal width (`COLUMNS`); below 60 is read as 60; absent means no limit (FR-104). */
  readonly width?: number;
}

const t = (text: string, max: number = CAPS.message) => escapeText(text, "terminal", max);
const pathText = (path: string) => t(path, CAPS.path);
const WORD: Readonly<Record<ScoreVerdict, string>> = {
  pass: "PASS",
  warn: "WARN",
  fail: "FAIL",
  unmeasured: "NO BREAKS TO RUN",
};
const TONE: Readonly<Record<ScoreVerdict, Tone>> = {
  pass: "green",
  warn: "yellow",
  fail: "red",
  unmeasured: "bold",
};
const MAX_PER_FILE = 10;
const MAX_LINES_LISTED = 20;
const pct = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;

function rangeText(report: ReportV1): string {
  const r = report.run.range;
  if (r.input !== null) {
    return t(r.input, CAPS.name);
  }
  const head = r.head === "WORKTREE" ? "working tree" : r.head.slice(0, 12);
  const base = r.defaultBranch === null ? r.base.slice(0, 12) : t(r.defaultBranch, CAPS.name);
  return `${base}...${head}`;
}

function header(report: ReportV1): string[] {
  const runners = [...new Set(report.run.packages.map((p) => p.runner))].join(", ");
  const seed = report.run.seed === null ? "" : ` · seed ${report.run.seed}`;
  const source = report.files.filter((f) => f.role === "source");
  const tests = report.files.filter((f) => f.role === "test").length;
  const lines = source.reduce((n, f) => n + f.changedLines, 0);
  const out = [
    `wouldfail ${t(report.tool.version, 32)} · ${rangeText(report)}${runners === "" ? "" : ` · ${runners}`}${seed}`,
    `scope  ${source.length} source file(s) · ${lines} changed line(s) · ${tests} test file(s) (tamper only)`,
  ];
  if (report.run.notRunReason === null && report.mutants.some(wasSelected)) {
    const { count, passed } = report.run.canaries;
    out.push(`base   tests pass on the unmodified code · canaries ${passed}/${count} passed`);
  }
  return out;
}

function scoreReason(report: ReportV1): string {
  const { summary, run } = report;
  if (summary.scoreVerdict === "unmeasured") {
    return "nothing measured";
  }
  if (summary.scored === 0) {
    return "nothing to score";
  }
  if (summary.scored < run.thresholds.minMutants) {
    return `fewer than ${run.thresholds.minMutants} scored mutants`;
  }
  switch (summary.scoreVerdict) {
    case "fail":
      return `below ${pct(run.thresholds.failBelow)}`;
    case "warn":
      return `below ${pct(run.thresholds.warnBelow)}`;
    case "pass":
      return `at or above ${pct(run.thresholds.warnBelow)}`;
  }
}

function verdictBlock(report: ReportV1, paint: ReturnType<typeof painter>): string[] {
  const { summary } = report;
  const error = summary.error;
  if (error !== null) {
    const out = [
      `${paint("bold", "NOT MEASURED")}  ${codeWord(error.code)} (${classWord(error.class)}): ${t(error.message)}`,
      `  fix:  ${t(error.hint)}`,
    ];
    for (const cause of error.details.slice(1)) {
      out.push(
        `  also ${codeWord(cause.code)} (${classWord(cause.class)}): ${t(cause.message)}`,
        `  fix:  ${t(cause.hint)}`,
      );
    }
    out.push("This run did not measure the change; it is not a verdict on the tests.");
    return out;
  }
  const verdict = summary.verdict as ScoreVerdict;
  const out = [
    `${paint(TONE[verdict], WORD[verdict])}  test strength ${formatScore(summary.caught, summary.scored)}`,
    `      score ${summary.scoreVerdict} (${scoreReason(report)}) · tamper ${summary.tamperVerdict} · file floor ${summary.floorVerdict}`,
  ];
  if (summary.scored > 0) {
    out.push(
      `We made ${summary.scored} small breaks in the code this PR changed. Tests caught ${summary.caught}.`,
    );
  }
  const counted = countedAsMissed(report);
  if (counted !== null) {
    out.push(counted);
  }
  if (summary.scoreVerdict === "unmeasured") {
    out.push(
      NOTHING_MEASURED,
      ...unmeasuredFiles(report).map((f) => `  ${pathText(f.path)}  ${f.reason}`),
    );
  }
  const partly = partlyUnmeasured(report, pathText);
  if (partly !== null) {
    out.push(partly);
  }
  return out;
}

function where(f: ReportTamper): string {
  return f.span === "file" || f.line === 0 ? pathText(f.file) : `${pathText(f.file)}:${f.line}`;
}

function tamperBlock(report: ReportV1): string[] {
  if (report.tamper.length === 0) {
    return [];
  }
  const rows = report.tamper.flatMap((f) => [
    `  ${f.severity.padEnd(5)}  ${t(f.rule, CAPS.name)}  ${f.file === "" ? "(run)" : where(f)}  ${t(f.message)}`,
    `         fix: ${t(f.fix)}`,
  ]);
  return ["", `Tampering (${report.tamper.length})`, ...rows];
}

/** Report notices (WF-W209, and WF-E326/WF-E327 on a FAIL that stands): code and message. */
function noticeBlock(report: ReportV1): string[] {
  if (report.notices.length === 0) {
    return [];
  }
  const rows = report.notices.map((n) => `  notice  ${codeWord(n.code)}  ${t(n.message)}`);
  return ["", `Notices (${report.notices.length})`, ...rows];
}

function floorBlock(report: ReportV1): string[] {
  const floored = report.files.filter((f) => f.floor !== null);
  if (floored.length === 0) {
    return [];
  }
  return [
    "",
    `Files below the floor (${floored.length})`,
    ...floored.map((f) => {
      const what = floorText(f);
      // A reason next to the counts ("no covering tests") comes from the same closed set.
      const reason = floorText({ caught: 0, scored: 0, floorReason: f.floorReason });
      const why = f.scored > 0 && reason !== "not measured" ? ` (${reason})` : "";
      return `  ${f.floor}  ${pathText(f.path)}: ${what}${why}`;
    }),
  ];
}

function byFile(mutants: readonly ReportMutant[]): Map<string, ReportMutant[]> {
  const out = new Map<string, ReportMutant[]>();
  for (const m of mutants) {
    out.set(m.file, [...(out.get(m.file) ?? []), m]);
  }
  return out;
}

/** Shrinks the two code parts of a survivor row until it fits; the location stays whole. */
function fitRow(
  head: string,
  before: string,
  after: string,
  tail: string,
  ran: string,
  width: number | null,
): string {
  const row = (b: string, a: string, r: string) => `${head}${b}  →  ${a}${tail}${r}`;
  if (width === null || visibleLength(row(before, after, ran)) <= width) {
    return row(before, after, ran);
  }
  const room = width - visibleLength(row("", "", ""));
  const each = Math.max(8, Math.floor(room / 2));
  const shortAfter = after === "(statement removed)" ? "(removed)" : cutAtToken(after, each);
  return row(cutAtToken(before, each), shortAfter, "");
}

function survivorBlock(report: ReportV1, width: number | null): string[] {
  const survived = report.mutants.filter((m) => m.status === "survived" && !isCountedAsMissed(m));
  if (survived.length === 0) {
    return [];
  }
  const out = ["", `Not noticed: code was broken and every test still passed (${survived.length})`];
  for (const [file, list] of byFile(survived)) {
    out.push(`  ${pathText(file)}`);
    for (const m of list.slice(0, MAX_PER_FILE)) {
      const shown = m.operator === "delete" ? "(statement removed)" : t(m.replacement, CAPS.line);
      const ran =
        m.tests.length === 0
          ? ""
          : `   ran: ${m.tests
              .slice(0, 3)
              .map((x) => t(x, CAPS.name))
              .join(", ")}${m.tests.length > 3 ? ` (+${m.tests.length - 3})` : ""}`;
      out.push(
        fitRow(
          `    survived  ${pathText(file)}:${m.line}:${m.column}   `,
          t(m.original, CAPS.line),
          shown,
          `   ${m.operator}`,
          ran,
          width,
        ),
      );
    }
    if (list.length > MAX_PER_FILE) {
      out.push(`    ... ${list.length - MAX_PER_FILE} more in this file`);
    }
  }
  return out;
}

/** PE-62: breaks without a result that count as missed. Nothing says their tests passed. */
function countedBlock(report: ReportV1): string[] {
  const counted = report.mutants.filter(isCountedAsMissed);
  return counted.length === 0
    ? []
    : [
        "",
        `No result, counted as missed (${counted.length})`,
        ...[...byFile(counted)].flatMap(([file, list]) => [
          ...list
            .slice(0, MAX_PER_FILE)
            .map(
              (m) =>
                `  no result  ${pathText(file)}:${m.line}:${m.column}   ${m.operator}   ${whyCounted(m)}`,
            ),
          ...(list.length > MAX_PER_FILE
            ? [`  ... ${list.length - MAX_PER_FILE} more in this file`]
            : []),
        ]),
      ];
}

function uncoveredBlock(report: ReportV1): string[] {
  const uncovered = report.mutants.filter((m) => m.status === "uncovered");
  if (uncovered.length === 0) {
    return [];
  }
  const out = ["", `No test runs this code (${uncovered.length})`];
  for (const [file, list] of byFile(uncovered)) {
    const lines = new Map<number, number>();
    for (const m of list) {
      lines.set(m.line, (lines.get(m.line) ?? 0) + 1);
    }
    for (const [line, count] of lines) {
      out.push(
        `  uncovered  ${pathText(file)}:${line}   no test runs this line (${count} break${count === 1 ? "" : "s"})`,
      );
    }
  }
  return out;
}

function lineList(lines: readonly number[]): string {
  const shown = lines
    .slice(0, MAX_LINES_LISTED)
    .map((l) => `L${l}`)
    .join(", ");
  return lines.length > MAX_LINES_LISTED
    ? `${shown} and ${lines.length - MAX_LINES_LISTED} more`
    : shown;
}

/** Every changed file that was not (fully) measured, with its reason (P2-W2, P2-W4, M5). */
function uncheckedBlock(report: ReportV1): string[] {
  const rows: string[] = [];
  // Files with nothing measured have their own block at the top.
  const named = new Set([...report.notSampled, ...unmeasuredFiles(report).map((f) => f.path)]);
  for (const path of report.notSampled) {
    rows.push(
      `  ${pathText(path)}  not sampled: the cap was reached before this file got a mutant`,
    );
  }
  for (const u of report.unmutated.filter((x) => !named.has(x.path))) {
    rows.push(`  ${pathText(u.path)}  no mutants: ${t(u.reason)}`);
  }
  for (const f of report.files.filter((x) => x.unsampledLines.length > 0)) {
    rows.push(
      `  ${pathText(f.path)}  ${f.unsampledLines.length} changed line(s) not sampled: ${lineList(f.unsampledLines)}`,
    );
  }
  for (const s of report.skipped) {
    rows.push(`  ${pathText(s.path)}  excluded: ${t(s.reason, CAPS.name)}`);
  }
  if (
    report.run.linesSampled !== null &&
    report.run.linesSampled.mutated < report.run.linesSampled.total
  ) {
    rows.unshift(
      `  sampled ${report.run.linesSampled.mutated} of ${report.run.linesSampled.total} lines`,
    );
  }
  return rows.length === 0 ? [] : ["", "Not checked", ...rows];
}

function footer(report: ReportV1): string[] {
  const { counts, excluded } = report.summary;
  const notRun =
    report.run.notRunReason === null ? "" : ` · mutants not run: ${report.run.notRunReason}`;
  return [
    "",
    `caught ${report.summary.caught} · ${survivedText(report).replace(/^(\d+) survived/, "survived $1")} · uncovered ${counts.uncovered} · timeout ${counts.timeout} · excluded: invalid ${excluded.invalid}, ignored ${excluded.ignored}, equivalent ${excluded.equivalent}, not run ${excluded.notRun}${notRun}`,
  ];
}

/** Why the final verdict is what it is, for the recap (TC-REP-009's threshold phrase). */
function driver(report: ReportV1): string {
  const { summary, run } = report;
  if (summary.verdict === summary.scoreVerdict && summary.scored >= run.thresholds.minMutants) {
    switch (summary.scoreVerdict) {
      case "fail":
        return `fails below ${pct(run.thresholds.failBelow)}`;
      case "warn":
        return `warns below ${pct(run.thresholds.warnBelow)}`;
      case "pass":
        return `passes at ${pct(run.thresholds.warnBelow)}`;
    }
  }
  if (summary.verdict === summary.tamperVerdict && summary.verdict !== "pass") {
    return `tampering (${summary.tamper.errors} error, ${summary.tamper.warnings} warn)`;
  }
  if (summary.verdict === summary.floorVerdict && summary.verdict !== "pass") {
    return `${report.files.filter((f) => f.floor !== null).length} file(s) below the floor`;
  }
  return scoreReason(report);
}

/** The last line (W-28, TC-REP-009): `<VERDICT> <caught>/<scored> (<pct>%) · <phrase>`. */
function recap(report: ReportV1, paint: ReturnType<typeof painter>): string {
  const { summary } = report;
  if (summary.error !== null) {
    return `${paint("bold", "NOT MEASURED")} (${summary.error.causes.join(", ")}) · cannot measure, exit ${summary.exitCode}`;
  }
  const verdict = summary.verdict as ScoreVerdict;
  const mode = report.run.mode === "observe" ? " (observe mode, not blocking)" : "";
  if (summary.verdict === "unmeasured") {
    const fails = summary.exitCode === 1 ? " · fails: failOnUnmeasured is on" : "";
    return `${paint(TONE.unmeasured, WORD.unmeasured)}${mode} · no test was run against this change${fails}`;
  }
  return `${paint(TONE[verdict], WORD[verdict])}${mode} ${formatScore(summary.caught, summary.scored)} · ${driver(report)}`;
}

/** The next step (FR-50): one fixed line, before the recap. */
function nextStep(report: ReportV1): string[] {
  if (report.summary.error !== null) {
    return ["", "Next: fix the cause above, then run wouldfail again."];
  }
  if (report.summary.counts.survived + report.summary.counts.uncovered > 0) {
    return [
      "",
      "Next: add assertions that pin the exact behaviour of the lines above.",
      "      Agent-readable: wouldfail --format agent · Full report: wouldfail report-path",
    ];
  }
  return report.tamper.length > 0 ? ["", "Next: fix the tamper findings above."] : [];
}

const BOUNDARY = /[\s()[\]{},;.:+\-*/%=<>!&|?]/;

/** Cut to at most `max` terminal columns at a token boundary, ending with `…` (FR-104). */
function cutAtToken(text: string, max: number): string {
  if (columns(text) <= max) {
    return text;
  }
  const chars = [...text];
  // The longest prefix that leaves one column for the ellipsis.
  let end = 0;
  let used = 0;
  while (end < chars.length && used + charColumns(chars[end] ?? " ") <= max - 1) {
    used += charColumns(chars[end] ?? " ");
    end += 1;
  }
  end = Math.max(1, end);
  while (end > 1 && !BOUNDARY.test(chars[end] ?? " ") && !BOUNDARY.test(chars[end - 1] ?? " ")) {
    end -= 1;
  }
  return `${chars.slice(0, end).join("").trimEnd()}…`;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches the SGR codes painter() adds.
const SGR = /\u001b\[[0-9;]*m/g;
const visibleLength = (line: string) => columns(line.replace(SGR, ""));

/**
 * Fit one line to the width: wrap ` · ` lists, else cut at a token boundary (FR-104). Coloured
 * lines (the verdict and the recap) are short and are never cut, so no SGR code is split.
 */
function fitLine(line: string, width: number): string[] {
  if (visibleLength(line) <= width || line.includes("\u001b")) {
    return [line];
  }
  const indent = line.match(/^ */)?.[0] ?? "";
  const parts = line.split(" · ");
  if (parts.length > 1) {
    const out: string[] = [];
    let current = parts[0] ?? "";
    for (const part of parts.slice(1)) {
      if (visibleLength(`${current} · ${part}`) <= width) {
        current = `${current} · ${part}`;
      } else {
        out.push(current);
        current = `${indent}  ${part}`;
      }
    }
    out.push(current);
    return out.flatMap((l) => (visibleLength(l) <= width ? [l] : wrapWords(l, width, indent)));
  }
  return wrapWords(line, width, indent);
}

/** Wraps at spaces (never inside a token); a single token wider than the line is cut. */
function wrapWords(line: string, width: number, indent: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const word of line.trimStart().split(" ")) {
    const next = current === "" ? `${indent}${word}` : `${current} ${word}`;
    if (visibleLength(next) <= width || current === "") {
      current = next;
    } else {
      out.push(current);
      current = `${indent}  ${word}`;
    }
  }
  out.push(current);
  return out.map((l) => (visibleLength(l) <= width ? l : cutAtToken(l, width)));
}

export function renderPretty(report: ReportV1, options: PrettyOptions): string {
  const paint = painter(options.color);
  const width = options.width === undefined ? null : Math.max(60, options.width);
  const lines = [
    ...header(report),
    "",
    ...verdictBlock(report, paint),
    ...tamperBlock(report),
    ...noticeBlock(report),
    ...floorBlock(report),
    ...survivorBlock(report, width),
    ...countedBlock(report),
    ...uncoveredBlock(report),
    ...uncheckedBlock(report),
    ...footer(report),
    ...nextStep(report),
    "",
    recap(report, paint),
  ];
  const shown = width === null ? lines : lines.flatMap((l) => fitLine(l, width));
  return `${neutralizeCommands(shown.join("\n"))}\n`;
}
