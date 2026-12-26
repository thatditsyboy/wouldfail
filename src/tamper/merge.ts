/**
 * Scope findings (R-WD1 attributes, R-WD6 content rules, P2-W3/P4-W1 parse, P4-W3 interpreter)
 * become tamper findings here, exactly once (TC-TMP-819): the tamper list is the one source of
 * truth for every output. Byte and size routes carry `line: 0` and `span: "file"` (OQ-24).
 *
 * R-WD7 backstop: when the change deletes (or renames away) a file that was source at base, a
 * new file that scope excluded by its content is judged as base source, so scope's new-file
 * warning becomes an error. Scope itself owns the cannot-measure codes (WF-E319, WF-E320).
 */
import type { ScopeFinding } from "../core/types.ts";
import { finding, type RuleContext } from "./context.ts";
import { langOf } from "./files.ts";
import { DEFAULT_TEST_GLOBS, globMatcher } from "./glob.ts";
import { splitLines } from "./line-diff.ts";
import type { RawFinding } from "./types.ts";

const TEST_FILE = globMatcher(DEFAULT_TEST_GLOBS);
const MARKER = /@generated|DO NOT EDIT/;
export const MOVED_SOURCE_FIX = "keep the code under a source path so its changes are measured";

function longestLine(lines: readonly string[]): number {
  let best = 0;
  for (const [i, line] of lines.entries()) {
    if (line.length > (lines[best] ?? "").length) {
      best = i;
    }
  }
  return best + 1;
}

function lineOf(ctx: RuleContext, f: ScopeFinding): { line: number; span?: "file" } {
  if (ctx.input.unmeasurable.some((u) => u.path === f.path)) {
    return { line: 0, span: "file" };
  }
  const text = ctx.files.text("head", f.file);
  const change = ctx.byPath.get(f.file);
  if (text === null) {
    return { line: 0, span: "file" };
  }
  const lines = splitLines(text);
  if (f.file.endsWith(".gitattributes") && change !== undefined) {
    // The first added attribute line of that file: the change that would take source out.
    const added = [...ctx.files.diff(change).added].sort((a, b) => a - b);
    const attribute = added.find((l) => /^\s*[^#\s]/.test(lines[l - 1] ?? ""));
    return { line: attribute ?? added[0] ?? 1 };
  }
  if (/generated/.test(f.message)) {
    return { line: lines.slice(0, 5).findIndex((l) => MARKER.test(l)) + 1 || 1 };
  }
  if (/minified/.test(f.message)) {
    return { line: longestLine(lines) };
  }
  return { line: 0, span: "file" };
}

/** True when the change deletes or renames away a file that was source at base (R-WD7). */
function deletesBaseSource(ctx: RuleContext): boolean {
  return ctx.input.changes.some((c) => {
    const gone = c.status === "deleted" ? c.path : c.status === "renamed" ? c.oldPath : null;
    return (
      gone !== null &&
      langOf(gone) !== null &&
      !TEST_FILE(gone) &&
      !/\.config\.|\.d\.[cm]?ts$/.test(gone)
    );
  });
}

export function mergeScopeFindings(ctx: RuleContext): RawFinding[] {
  const escalate = deletesBaseSource(ctx);
  const seen = new Set<string>();
  const out: RawFinding[] = [];
  for (const f of ctx.input.scopeFindings) {
    // R-WD8's own warns name their cause and are not R-WD6 content warns (no R-WD7 escalation).
    const contentWarn =
      f.severity === "warn" && f.file === f.path && !f.message.endsWith("(R-WD8)");
    const severity = contentWarn && escalate ? "error" : f.severity;
    const message =
      contentWarn && escalate
        ? `${f.message.replace(/; check that it is not hand-written source$/, "")}; the change also deletes source from the base ref, so ${f.path} is judged as base source (R-WD7)`
        : f.message;
    const key = `${f.file}\0${f.path}\0${severity}\0${f.subRule ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const at = lineOf(ctx, f);
    const rule = f.subRule === "unmeasurable" ? "T08.unmeasurable" : "T08";
    const made = finding(rule, severity, { file: f.file, line: at.line }, message, f.path);
    // R-WD8: moved source is fixed by keeping it measured, not by reverting a runner change.
    const raw = f.subRule === "unmeasurable" ? { ...made, fix: MOVED_SOURCE_FIX } : made;
    out.push(at.span === undefined ? raw : { ...raw, span: at.span });
  }
  return out;
}
