/**
 * The pre-run estimate and the live counter (DX-7, PLAN §3.6.31), on stderr, for the pretty
 * report only, so `--format json` and every other format print exactly what they did before.
 *
 * - One line once the first baseline is done: "N breaks on M lines, about X s". X is the time one
 *   test run of the baseline took, times the rounds the workers need for N breaks: an honest
 *   upper-side guess, never a promise (only `--demo` has a time bar, BT-11).
 * - `--progress auto` (the default) adds a counter that rewrites one stderr line when stderr is a
 *   terminal, and nothing more otherwise; `plain` prints a line at each quarter instead; `off`
 *   prints nothing. The counter's line is cleared before the report is printed.
 */
import type { RunProgress } from "../core/progress.ts";

export type ProgressMode = "auto" | "plain" | "off";

export interface ProgressDisplay extends RunProgress {
  /** Clears the live line, if one is showing. Call before the report is printed. */
  finish(): void;
}

/** "about 7 s", "about 3 min": whole seconds below 90 s, whole minutes above. */
export function aboutTime(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 90 ? `about ${seconds} s` : `about ${Math.round(seconds / 60)} min`;
}

/** The DX-7 line for `mutants` breaks on `lines` lines with this baseline and worker count. */
export function estimateLine(info: {
  readonly mutants: number;
  readonly lines: number;
  readonly workers: number;
  readonly baselineMs: number;
}): string {
  const rounds = Math.ceil(info.mutants / Math.max(1, info.workers));
  const breaks = `${info.mutants} ${info.mutants === 1 ? "break" : "breaks"}`;
  const lines = `${info.lines} ${info.lines === 1 ? "line" : "lines"}`;
  return `wouldfail: ${breaks} on ${lines}, ${aboutTime(rounds * info.baselineMs)}`;
}

export function createProgress(options: {
  readonly mode: ProgressMode;
  /** stderr is a terminal (only then does `auto` rewrite a line). */
  readonly tty: boolean;
  readonly write: (text: string) => void;
  /** For throttling the live line; `performance.now` by default. */
  readonly now?: () => number;
}): ProgressDisplay | null {
  if (options.mode === "off") {
    return null;
  }
  const now = options.now ?? (() => performance.now());
  const live = options.mode === "auto" && options.tty;
  let start: { mutants: number; lines: number; workers: number } | null = null;
  let estimated = false;
  let shown = "";
  let lastWrite = Number.NEGATIVE_INFINITY;
  let quarter = 0;
  const total = () => start?.mutants ?? 0;
  const counter = (done: number) =>
    `wouldfail: ${Math.min(done, total())}/${total()} breaks checked`;
  return {
    start(info) {
      start = { ...info };
    },
    baseline(info) {
      if (estimated || start === null || start.mutants === 0) {
        return;
      }
      estimated = true;
      options.write(`${estimateLine({ ...start, baselineMs: info.wallMs })}\n`);
    },
    settled(done) {
      if (start === null || total() === 0) {
        return;
      }
      if (live) {
        const at = now();
        if (at - lastWrite < 100 && done < total()) {
          return;
        }
        lastWrite = at;
        const text = counter(done);
        options.write(`\r${text}${" ".repeat(Math.max(0, shown.length - text.length))}`);
        shown = text;
      } else if (options.mode === "plain") {
        const reached = Math.floor((Math.min(done, total()) * 4) / total());
        if (reached > quarter) {
          quarter = reached;
          options.write(`${counter(done)}\n`);
        }
      }
    },
    finish() {
      if (shown !== "") {
        options.write(`\r${" ".repeat(shown.length)}\r`);
        shown = "";
      }
    },
  };
}
