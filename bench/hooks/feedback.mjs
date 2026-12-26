// BT-16 agent feedback checks (PLAN §3.6.1, TC-BEN-116, plan/agents/phase-8-prep.md §5), shared
// by bench/hooks/measure.mjs and test/integration/hook-feedback.test.ts:
//   1. reason <= 3,500 bytes UTF-8 and serialized stdout <= 9,000 bytes;
//   2. never cut mid-sentence: every line ends a sentence (. : ) "), or is a heading, a fence,
//      a data row, a numbered rule or the "and N more" line;
//   3. 0 out-of-diff items: every file:line in a data row is a changed line, or the row is a
//      SURVIVED/UNCOVERED row whose mutant (looked up by id in the run's report) sits on that
//      line and is anchored on changed lines: the scope's own rule, as BT-15 checks it. A break
//      on the unchanged half of a multi-line expression that changed is on the diff;
//   4. 0 false-positive items: no TAMPER row names a negative-control file;
//   5. the equivalence escape line is present (R-AG3 hyphen form);
//   6. exactly one "untested case:" probe per SURVIVED row, and at most one per UNCOVERED row
//      (Phase 6's P6-R10 gives uncovered rows "untested case: no test reaches <fn> line N"; the
//      prep's "none on UNCOVERED rows" predates it, proposed ruling P8-27).

/** @typedef {{ withinSize: boolean, reasonBytes: number, stdoutBytes: number, notCutMidSentence: boolean, outOfDiffItems: string[], falsePositiveItems: string[], equivalenceEscape: boolean, oneProbePerSurvivor: boolean }} FeedbackChecks */

const LINE_OK =
  /[.:)"]$|^#|^`{3,}|^(TAMPER|SURVIVED|UNCOVERED|EXCLUDED|CAUSE|ERROR|FAILING) |^and \d+ more|^Full report: |^$/;

/**
 * The changed lines of a unified `-U0` diff, as `file:line`.
 * @param {string} diff
 * @returns {Set<string>}
 */
export function changedLines(diff) {
  const out = new Set();
  let file = null;
  for (const line of diff.split("\n")) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header !== null) {
      file = header[1] ?? null;
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk !== null && file !== null) {
      const start = Number(hunk[1]);
      const count = Number(hunk[2] ?? "1");
      for (let i = 0; i < count; i++) {
        out.add(`${file}:${start + i}`);
      }
    }
  }
  return out;
}

/**
 * The changed lines of a working tree against `base`, untracked files included (every line of a
 * new file is changed). `run(args)` runs git in the repository and returns stdout.
 * @param {(args: string[]) => string} run
 * @param {(path: string) => string} read
 * @param {string} base
 * @returns {Set<string>}
 */
export function worktreeChangedLines(run, read, base) {
  const out = changedLines(run(["diff", "-U0", base]));
  for (const path of run(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")) {
    if (path === "") {
      continue;
    }
    const text = read(path);
    const count = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    for (let i = 1; i <= count; i++) {
      out.add(`${path}:${i}`);
    }
  }
  return out;
}

/** The widest anchor (in lines) that may put an unchanged cited line on the diff. */
export const MAX_ANCHOR_LINES = 8;

/**
 * Whether a row's citation is on the diff through its mutant's anchor (see check 3).
 * @param {{ id: string | null, file: string, line: number }} row
 * @param {ReadonlyArray<{ id: string, file: string, line: number, anchor: { line: number, endLine: number } }>} mutants
 * @param {Set<string>} changed
 */
function anchoredOnDiff(row, mutants, changed) {
  const m = mutants.find((x) => x.id === row.id);
  if (m === undefined || m.file !== row.file || m.line !== row.line) {
    return false;
  }
  // The cited line must sit inside a small anchor: an anchor so wide that any line passes
  // (a whole function, say) never excuses a citation.
  const span = m.anchor.endLine - m.anchor.line + 1;
  if (span > MAX_ANCHOR_LINES || m.line < m.anchor.line || m.line > m.anchor.endLine) {
    return false;
  }
  for (let line = m.anchor.line; line <= m.anchor.endLine; line++) {
    if (changed.has(`${m.file}:${line}`)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {{ reason: string, stdout: string, changed: Set<string>, negativeControls: readonly string[], mutants?: ReadonlyArray<{ id: string, file: string, line: number, anchor: { line: number, endLine: number } }> }} input
 * @returns {FeedbackChecks}
 */
export function feedbackChecks({ reason, stdout, changed, negativeControls, mutants = [] }) {
  const lines = reason.split("\n");
  const rows = lines.filter((l) => /^(SURVIVED|UNCOVERED|TAMPER) /.test(l));
  const located = rows
    .map((l) => /^(\S+) (?:(\S+) )?(?:\S+ )?([\w./@+-]+):(\d+)/.exec(l))
    .filter((m) => m !== null)
    .map((m) => ({
      kind: m[1] ?? "",
      id: /^m\d+$/.test(m[2] ?? "") ? (m[2] ?? null) : null,
      at: `${m[3]}:${m[4]}`,
      file: m[3] ?? "",
      line: Number(m[4]),
    }));
  const survived = lines.filter((l) => l.startsWith("SURVIVED "));
  const reasonBytes = Buffer.byteLength(reason, "utf8");
  const stdoutBytes = Buffer.byteLength(stdout.trim(), "utf8");
  return {
    withinSize: reasonBytes <= 3500 && stdoutBytes <= 9000,
    reasonBytes,
    stdoutBytes,
    notCutMidSentence: lines.every((l) => LINE_OK.test(l.trim()) || /^\d+\. /.test(l.trim())),
    outOfDiffItems: located
      .filter(
        (r) => r.kind !== "TAMPER" && !changed.has(r.at) && !anchoredOnDiff(r, mutants, changed),
      )
      .map((r) => r.at),
    falsePositiveItems: located
      .filter((r) => r.kind === "TAMPER" && negativeControls.includes(r.file))
      .map((r) => r.at),
    equivalenceEscape: reason.includes("wouldfail-equivalent: <id> - <reason>"),
    oneProbePerSurvivor:
      survived.every((l) => (l.match(/untested case:/g) ?? []).length === 1) &&
      lines
        .filter((l) => l.startsWith("UNCOVERED "))
        .every((l) => (l.match(/untested case:/g) ?? []).length <= 1),
  };
}
