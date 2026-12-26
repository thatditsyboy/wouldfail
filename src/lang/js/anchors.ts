/**
 * Changed line → anchor mapping (02 §2.3, R4, FR-119).
 *
 * effectiveLines(anchor) = the lines the anchor spans, minus the lines covered only by nested
 * function bodies and class bodies inside it. A mutant is in scope when its anchor's effective
 * lines meet a changed line. So a changed operand line brings its operator in even when the
 * operator token is on another line, and an edit inside a callback does not bring in the
 * operators of the call that encloses the callback.
 */
import { anyInRange, type LineIndex, lineEnd, lineOf, lineStart } from "../../core/lines.ts";

export interface Span {
  readonly start: number;
  readonly end: number;
}

export interface OverlapContext {
  readonly index: LineIndex;
  /** Changed lines, ascending. */
  readonly changed: readonly number[];
  /** Function and class bodies in the file, sorted by start. */
  readonly bodies: readonly Span[];
}

/** First index in `bodies` whose start is >= `offset`. */
function firstFrom(bodies: readonly Span[], offset: number): number {
  let lo = 0;
  let hi = bodies.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((bodies[mid]?.start ?? 0) < offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** True when `[from, to)` (or the point `from` when empty) lies inside one nested body. */
function coveredByBody(ctx: OverlapContext, anchor: Span, from: number, to: number): boolean {
  for (let i = firstFrom(ctx.bodies, anchor.start); i < ctx.bodies.length; i++) {
    const body = ctx.bodies[i];
    if (body === undefined || body.start >= anchor.end) {
      break;
    }
    if (body.end > anchor.end || (body.start === anchor.start && body.end === anchor.end)) {
      continue;
    }
    const inside = from === to ? body.start <= from && from < body.end : body.start <= from;
    if (inside && to <= body.end) {
      return true;
    }
  }
  return false;
}

/**
 * The changed lines among the span's effective lines (the span's lines minus those covered only
 * by nested function or class bodies inside it). Used for anchors, and for skip-list contexts so
 * that a callback passed to a logging call is not counted as skipped.
 */
export function effectiveChanged(ctx: OverlapContext, anchor: Span): number[] {
  const first = lineOf(ctx.index, anchor.start);
  const last = lineOf(ctx.index, Math.max(anchor.start, anchor.end - 1));
  if (!anyInRange(ctx.changed, first, last)) {
    return [];
  }
  const out: number[] = [];
  for (const line of ctx.changed) {
    if (line < first || line > last) {
      continue;
    }
    const from = Math.max(anchor.start, lineStart(ctx.index, line));
    const to = Math.min(anchor.end, lineEnd(ctx.index, line));
    if (!coveredByBody(ctx, anchor, from, Math.max(from, to))) {
      out.push(line);
    }
  }
  return out;
}

/** Whether the anchor's effective lines meet a changed line. */
export function inScope(ctx: OverlapContext, anchor: Span): boolean {
  return effectiveChanged(ctx, anchor).length > 0;
}
