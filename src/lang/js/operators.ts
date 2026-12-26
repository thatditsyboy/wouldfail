/**
 * The JS/TS operator catalogue (02 §2.4.1 as amended by R3b, R19 and PLAN §3.6.3): which
 * candidates each AST node yields. Scope (overlap with changed lines), the skip list and the
 * per-class toggles are applied by the caller's `emit`.
 */
import type { Node } from "@babel/types";
import type { Operator } from "../../core/mutant-types.ts";
import { isClamp } from "./clamp.ts";
import { incrementInteger, isNumericEvident, isStringish, returnReplacement } from "./numeric.ts";
import { isAssertionCall, isLoggingCall, isRequireCall } from "./skip.ts";

/** A node and the key it sits under in its parent. */
export interface Frame {
  readonly node: Node;
  readonly key: string;
}

export interface Site {
  readonly text: string;
  readonly ts: boolean;
  /** Ancestors of the current node, outermost first; the last entry is the node itself. */
  readonly frames: readonly Frame[];
  readonly logging: readonly string[];
  /**
   * No `constant` mutants here: outside any function body (P4-R3), in a `for` init/update
   * clause or in a default value.
   */
  readonly noConstant: boolean;
  /** Identifiers annotated `number` in the enclosing function (R3b). */
  numbers(): ReadonlySet<string>;
  readonly returnType: Node | null;
  readonly generator: boolean;
  emit(
    operator: Operator,
    anchor: Node,
    span: readonly [number, number],
    replacement: string,
    equivalent?: "pattern:clamp",
  ): void;
}

const BOUNDARY: Readonly<Record<string, string>> = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" };
const EQUALITY: Readonly<Record<string, string>> = {
  "===": "!==",
  "!==": "===",
  "==": "!=",
  "!=": "==",
};
const ARITHMETIC: Readonly<Record<string, string>> = {
  "+": "-",
  "-": "+",
  "*": "/",
  "/": "*",
  "%": "*",
};
const ASSIGNMENT: Readonly<Record<string, string>> = {
  "+=": "-=",
  "-=": "+=",
  "*=": "/=",
  "/=": "*=",
};
const LOGICAL: Readonly<Record<string, string>> = { "&&": "||", "||": "&&", "??": "&&" };

/**
 * Offset of the operator token `op` between two operands: skips whitespace, comments and the
 * parentheses that close the left operand or open the right one. Null if not found.
 */
export function findOperator(text: string, from: number, to: number, op: string): number | null {
  let i = from;
  while (i < to) {
    const char = text[i];
    if (char === undefined) {
      return null;
    }
    if (/\s/.test(char) || char === "(" || char === ")") {
      i++;
    } else if (text.startsWith("//", i)) {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? to : nl + 1;
    } else if (text.startsWith("/*", i)) {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? to : close + 2;
    } else {
      return text.startsWith(op, i) ? i : null;
    }
  }
  return null;
}

function at(site: Site, back: number): Frame | undefined {
  return site.frames[site.frames.length - 1 - back];
}

function operatorSpan(site: Site, left: Node, right: Node, op: string): [number, number] | null {
  const start = findOperator(site.text, left.end ?? 0, right.start ?? 0, op);
  return start === null ? null : [start, start + op.length];
}

/** R3b: in TS, `+`/`-` swaps need a numeric-evident operand. */
function arithmeticAllowed(site: Site, op: string, left: Node, right: Node): boolean {
  if ((op === "+" || op === "+=") && (isStringish(left) || isStringish(right))) {
    return false;
  }
  if (!site.ts || !["+", "-", "+=", "-="].includes(op)) {
    return true;
  }
  const numbers = site.numbers();
  return isNumericEvident(left, numbers) || isNumericEvident(right, numbers);
}

export function binaryCandidates(node: Node, site: Site): void {
  if (node.type !== "BinaryExpression" || node.left.type === "PrivateName") {
    return;
  }
  const op = node.operator;
  const span = operatorSpan(site, node.left, node.right, op);
  if (span === null) {
    return;
  }
  const boundary = BOUNDARY[op];
  if (boundary !== undefined) {
    const parent = at(site, 1)?.node;
    const clamp = isClamp(node, parent, at(site, 2)?.node, site.text);
    site.emit("boundary", node, span, boundary, clamp ? "pattern:clamp" : undefined);
  }
  const equality = EQUALITY[op];
  if (equality !== undefined) {
    site.emit("equality", node, span, equality);
  }
  const arithmetic = ARITHMETIC[op];
  if (arithmetic !== undefined && arithmeticAllowed(site, op, node.left, node.right)) {
    site.emit("arithmetic", node, span, arithmetic);
  }
}

export function assignmentCandidates(node: Node, site: Site): void {
  if (node.type !== "AssignmentExpression") {
    return;
  }
  const swap = ASSIGNMENT[node.operator];
  if (swap === undefined || !arithmeticAllowed(site, node.operator, node.left, node.right)) {
    return;
  }
  const span = operatorSpan(site, node.left, node.right, node.operator);
  if (span !== null) {
    site.emit("arithmetic", node, span, swap);
  }
}

const isNullish = (node: Node | undefined): boolean =>
  node?.type === "LogicalExpression" && node.operator === "??";

/** A `??` with no parentheses of its own around it. */
const isBareNullish = (node: Node): boolean =>
  isNullish(node) && node.extra?.["parenthesized"] !== true;

/**
 * `&&` and `||` may not stand next to `??` without parentheses, so in a chain (`a ?? b ?? c`) the
 * edit takes them along: `(a && b) ?? c` and `(a ?? b) && c`. Everywhere else only the operator
 * itself changes. Which lines a mutant belongs to depends on the anchor, not on this span.
 */
export function logicalCandidates(node: Node, site: Site): void {
  if (node.type !== "LogicalExpression") {
    return;
  }
  const swap = LOGICAL[node.operator];
  const span = operatorSpan(site, node.left, node.right, node.operator);
  if (swap === undefined || span === null) {
    return;
  }
  const wrapLeft = node.operator === "??" && isBareNullish(node.left);
  const wrapAll = isBareNullish(node) && isNullish(at(site, 1)?.node);
  if (!wrapLeft && !wrapAll) {
    site.emit("logical", node, span, swap);
    return;
  }
  const [start, end] = [node.start ?? 0, node.end ?? 0];
  const leftEnd = node.left.end ?? 0;
  const left = site.text.slice(start, leftEnd);
  const edited = `${wrapLeft ? `(${left})` : left}${site.text.slice(leftEnd, span[0])}${swap}`;
  if (wrapAll) {
    const whole = `(${edited}${site.text.slice(span[1], end)})`;
    site.emit("logical", node, [start, end], whole);
  } else {
    site.emit("logical", node, [start, span[1]], edited);
  }
}

/**
 * `negate`: an `if` test (incl. `else if`) or a ternary test, unless it is already `!x`. Every `if`
 * test also becomes `false`, so the branch never runs: a last-resort candidate (PE-14).
 */
export function negateCandidates(node: Node, site: Site): void {
  if (node.type !== "IfStatement" && node.type !== "ConditionalExpression") {
    return;
  }
  const test = node.test;
  if (node.type === "IfStatement") {
    site.emit("negate", test, [test.start ?? 0, test.end ?? 0], "false");
  }
  if (test.type === "UnaryExpression" && test.operator === "!") {
    return;
  }
  const start = test.start ?? 0;
  const end = test.end ?? 0;
  site.emit("negate", test, [start, end], `!(${site.text.slice(start, end)})`);
}

export function returnCandidates(node: Node, site: Site): void {
  if (node.type !== "ReturnStatement" || !node.argument || site.generator) {
    return;
  }
  const replacement = returnReplacement(node.argument, {
    ts: site.ts,
    numbers: site.numbers(),
    returnType: site.returnType,
  });
  if (replacement !== null) {
    site.emit("return", node, [node.argument.start ?? 0, node.argument.end ?? 0], replacement);
  }
}

/** The call a statement makes: `f();`, `a?.b();`, `await f();`. */
function statementCall(node: Node): Node | null {
  if (node.type !== "ExpressionStatement") {
    return null;
  }
  const expr =
    node.expression.type === "AwaitExpression" ? node.expression.argument : node.expression;
  return expr.type === "CallExpression" || expr.type === "OptionalCallExpression" ? expr : null;
}

/**
 * `delete`: a call statement, or (coordinator ruling P4-R1) a `throw` statement, becomes an
 * empty statement `;`, which is valid wherever a statement or a body is required.
 */
export function deleteCandidates(node: Node, site: Site): void {
  if (node.type === "ThrowStatement") {
    site.emit("delete", node, [node.start ?? 0, node.end ?? 0], ";");
    return;
  }
  const call = statementCall(node);
  if (
    call === null ||
    (call.type !== "CallExpression" && call.type !== "OptionalCallExpression") ||
    call.callee.type === "Super" ||
    call.callee.type === "Import" ||
    isLoggingCall(call.callee, site.logging) ||
    isAssertionCall(call.callee) ||
    isRequireCall(call.callee)
  ) {
    return;
  }
  site.emit("delete", node, [node.start ?? 0, node.end ?? 0], ";");
}

export function booleanCandidates(node: Node, site: Site): void {
  if (node.type === "BooleanLiteral") {
    site.emit("boolean", node, [node.start ?? 0, node.end ?? 0], node.value ? "false" : "true");
  }
}

const COMPARE_OR_ARITH = new Set([
  "<",
  "<=",
  ">",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
  "+",
  "-",
  "*",
  "/",
  "%",
]);
const COMPOUND = new Set(["+=", "-=", "*=", "/=", "%="]);

/** Whether a literal (or `-literal`) sits where PLAN §3.6.3 allows a `constant` mutant. */
function constantContext(site: Site): boolean {
  let back = 1;
  let holder = at(site, back);
  let key = at(site, back - 1)?.key;
  if (holder?.node.type === "UnaryExpression" && ["-", "+"].includes(holder.node.operator)) {
    key = holder.key;
    back++;
    holder = at(site, back);
  }
  const parent = holder?.node;
  if (parent === undefined) {
    return false;
  }
  switch (parent.type) {
    case "BinaryExpression":
      return (
        COMPARE_OR_ARITH.has(parent.operator) &&
        !(
          parent.operator === "+" &&
          (isStringish(parent.left as Node) || isStringish(parent.right))
        )
      );
    case "AssignmentExpression":
      return key === "right" && COMPOUND.has(parent.operator);
    case "CallExpression":
    case "OptionalCallExpression":
    case "NewExpression":
      return key === "arguments";
    case "ReturnStatement":
      return key === "argument";
    case "VariableDeclarator":
      // P2-W7: the numeric initialiser of a local (`let sum = 0` gives `1`). Locals only: the
      // caller blocks module level (P4-R3) and `for` init clauses (§3.6.3).
      return key === "init";
    default:
      return false;
  }
}

export function constantCandidates(node: Node, site: Site): void {
  if (node.type !== "NumericLiteral" || site.noConstant || !constantContext(site)) {
    return;
  }
  const raw = site.text.slice(node.start ?? 0, node.end ?? 0);
  const replacement = incrementInteger(raw);
  if (replacement !== null) {
    site.emit("constant", node, [node.start ?? 0, node.end ?? 0], replacement);
  }
}
