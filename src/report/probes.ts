/**
 * Deterministic probes, the "untested case" of each survivor (FR-105, 03 §2.4): a fixed sentence
 * per operator, with the operand text cut from the mutated line. Probes are hints, never claims
 * about what the mutant returns. No LLM (D11): the same report always gives the same text.
 */
import { isLastResort } from "../core/mutant-types.ts";
import type { ReportMutant } from "../core/report-types.ts";
import { agentCode, agentFunction } from "../render/escape-agent.ts";

const OPERAND_MAX = 40;
const OPEN = "([{";
const CLOSE = ")]}";
/** Tokens that end an operand at depth 0, longest first. */
const STOPS_LOGICAL = ["&&", "||", "??", ",", ";", "?", ":", " and ", " or "];
const STOPS_COMPARE = ["===", "!==", "==", "!=", "<=", ">=", "<", ">", " is not ", " is "];
const KEYWORDS = /^(?:return|await|yield|throw|typeof|void|if|elif|while|assert)\s+/;

function stopAt(text: string, index: number, stops: readonly string[], forward: boolean): boolean {
  return stops.some((stop) =>
    forward ? text.startsWith(stop, index) : text.endsWith(stop, index + 1),
  );
}

/** Whether `=` at `i` is an assignment rather than part of a comparison or an arrow. */
function isAssignment(text: string, i: number): boolean {
  const before = text[i - 1] ?? "";
  const after = text[i + 1] ?? "";
  return text[i] === "=" && !"=!<>".includes(before) && after !== "=" && after !== ">";
}

function operand(text: string, from: number, forward: boolean, stops: readonly string[]): string {
  let depth = 0;
  let i = from;
  const step = forward ? 1 : -1;
  while (i >= 0 && i < text.length) {
    const ch = text[i] ?? "";
    const opens = forward ? OPEN : CLOSE;
    const closes = forward ? CLOSE : OPEN;
    if (opens.includes(ch)) {
      depth += 1;
    } else if (closes.includes(ch)) {
      if (depth === 0) {
        break;
      }
      depth -= 1;
    } else if (depth === 0 && (isAssignment(text, i) || stopAt(text, i, stops, forward))) {
      break;
    } else if (depth === 0 && forward && ch === "{") {
      break;
    }
    i += step;
  }
  const raw = forward ? text.slice(from, i) : text.slice(i + 1, from + 1);
  const trimmed = raw.trim().replace(KEYWORDS, "").trim();
  return trimmed.length > OPERAND_MAX ? `${trimmed.slice(0, OPERAND_MAX - 1)}…` : trimmed;
}

/** Where the mutated span sits in its line: the reported columns, else the first match. */
function spanOf(m: ReportMutant): { start: number; end: number } | null {
  const line = m.lineText.original;
  if (m.line === m.endLine && line.slice(m.column - 1, m.endColumn - 1) === m.original) {
    return { start: m.column - 1, end: m.endColumn - 1 };
  }
  const at = m.original.length === 0 ? -1 : line.indexOf(m.original);
  return at === -1 ? null : { start: at, end: at + m.original.length };
}

/** Left and right operands of the mutated operator, or null when they cannot be cut. */
export function operands(m: ReportMutant): { left: string; right: string } | null {
  const span = spanOf(m);
  if (span === null) {
    return null;
  }
  const stops = m.operator === "arithmetic" ? [...STOPS_LOGICAL, ...STOPS_COMPARE] : STOPS_LOGICAL;
  const text = m.lineText.original;
  const left = operand(text, span.start - 1, false, stops);
  const right = operand(text, span.end, true, stops);
  return left === "" || right === "" ? null : { left, right };
}

const tick = agentCode;
const fnName = (m: ReportMutant) => agentFunction(m.function) ?? "this function";

/** The callee of a removed call statement: `store.set(…)`. */
function callee(statement: string): string {
  const open = statement.indexOf("(");
  const name = (open === -1 ? statement : statement.slice(0, open)).trim().replace(/^await\s+/, "");
  const short = name.length > OPERAND_MAX ? `${name.slice(0, OPERAND_MAX - 1)}…` : name;
  return open === -1 ? short : `${short}(…)`;
}

/** The 03 §2.4 sentence for a surviving mutant. */
export function probe(m: ReportMutant): string {
  const ops = operands(m);
  const left = ops === null ? "?" : ops.left;
  const right = ops === null ? "?" : ops.right;
  switch (m.operator) {
    case "boundary":
      return `${tick(left)} equal to ${tick(right)}`;
    case "equality":
      return `a case where ${tick(left)} and ${tick(right)} differ (and one where they're equal)`;
    case "logical":
      if (m.original === "??") {
        return `${tick(left)} is a falsy non-null value (0, "", false)`;
      }
      return m.original === "and" || m.original === "or"
        ? `exactly one of ${tick(left)}, ${tick(right)} truthy`
        : `exactly one of ${tick(left)}, ${tick(right)} true`;
    case "boolean":
      return `the effect of this ${tick(m.original)} is never asserted`;
    case "arithmetic":
      return `the exact value of ${tick(`${left} ${m.original} ${right}`)} with a non-trivial ${tick(right)} (not 0/1)`;
    case "return":
      return `the value ${tick(fnName(m))} returns is never asserted exactly`;
    case "negate":
      if (isLastResort(m)) {
        return `a case where ${tick(m.original)} holds, with a result only that branch gives`;
      }
      return `both outcomes of ${tick(m.original)} with distinguishable results`;
    case "delete":
      return `the effect of ${tick(callee(m.original))} is never observed (state, output or collaborator call)`;
    case "constant":
      return `a case where the value ${tick(m.original)} and ${tick(m.replacement)} give different results`;
  }
}

/** The uncovered sentence (03 §2.4). */
export function uncoveredProbe(m: ReportMutant): string {
  return `no test reaches ${tick(fnName(m))} line ${m.line}`;
}

/**
 * The conventional sibling test file for a source path (FR-105, docs/agents.md): `a/b.ts` →
 * `a/b.test.ts`, `a/b.py` → `a/test_b.py`.
 */
export function siblingTest(path: string): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot <= 0 ? name : name.slice(0, dot);
  const ext = dot <= 0 ? "" : name.slice(dot);
  return ext === ".py" ? `${dir}test_${stem}.py` : `${dir}${stem}.test${ext}`;
}
