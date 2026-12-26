/**
 * Likely-equivalent clamp rule (PLAN §3.6.3, BT-3, TC-MUT-089). A `boundary` mutant of a
 * comparison `L op R` is marked `equivalent` (`pattern:clamp`) when the comparison only chooses
 * between `L` and `R` themselves:
 *  - `c ? X : Y` with {X, Y} = {L, R}  (`x > max ? max : x`, `x < min ? min : x`)
 *  - `if (c) return X; return Y;` (or `else return Y`) with {X, Y} = {L, R}
 *  - `if (c) T = X; [else T = Y;]` where the fall-through value of T is the other operand
 * At `L == R` both branches give the same value, so `<` and `<=` cannot be told apart.
 * Operands must be plain references or numbers so that evaluating them twice is harmless.
 */
import type { Node } from "@babel/types";

/** Normalised text of a plain operand, or null when the operand may have effects. */
function plain(node: Node, text: string): string | null {
  switch (node.type) {
    case "Identifier":
    case "ThisExpression":
    case "NumericLiteral":
      return text.slice(node.start ?? 0, node.end ?? 0).replace(/\s+/g, "");
    case "MemberExpression":
      return !node.computed && plain(node.object, text) !== null
        ? text.slice(node.start ?? 0, node.end ?? 0).replace(/\s+/g, "")
        : null;
    case "TSNonNullExpression":
      return plain(node.expression, text);
    default:
      return null;
  }
}

/** The single statement of a branch (a bare statement or a one-statement block). */
function only(node: Node | null | undefined): Node | null {
  if (node === null || node === undefined) {
    return null;
  }
  if (node.type === "BlockStatement") {
    return node.body.length === 1 ? (node.body[0] ?? null) : null;
  }
  return node;
}

type Outcome =
  | { readonly kind: "return"; readonly value: string }
  | { readonly kind: "assign"; readonly target: string; readonly value: string };

function outcome(statement: Node | null, text: string): Outcome | null {
  if (statement?.type === "ReturnStatement" && statement.argument) {
    const value = plain(statement.argument, text);
    return value === null ? null : { kind: "return", value };
  }
  if (
    statement?.type === "ExpressionStatement" &&
    statement.expression.type === "AssignmentExpression" &&
    statement.expression.operator === "="
  ) {
    const target = plain(statement.expression.left as Node, text);
    const value = plain(statement.expression.right, text);
    return target === null || value === null ? null : { kind: "assign", target, value };
  }
  return null;
}

const pairs = (a: string, b: string, l: string, r: string) =>
  (a === l && b === r) || (a === r && b === l);

/** The statement right after `node` in its enclosing statement list, if any. */
function nextStatement(ifNode: Node, parent: Node | undefined): Node | null {
  if (parent === undefined) {
    return null;
  }
  const list =
    parent.type === "BlockStatement" || parent.type === "Program"
      ? parent.body
      : parent.type === "SwitchCase"
        ? parent.consequent
        : null;
  if (list === null) {
    return null;
  }
  const at = (list as Node[]).indexOf(ifNode);
  return at === -1 ? null : ((list as Node[])[at + 1] ?? null);
}

function ifClamp(ifNode: Node, parent: Node | undefined, l: string, r: string, text: string) {
  if (ifNode.type !== "IfStatement") {
    return false;
  }
  const then = outcome(only(ifNode.consequent), text);
  if (then === null) {
    return false;
  }
  const alternate = ifNode.alternate ?? null;
  if (then.kind === "return") {
    const otherwise = outcome(
      alternate === null ? nextStatement(ifNode, parent) : only(alternate),
      text,
    );
    return otherwise?.kind === "return" && pairs(then.value, otherwise.value, l, r);
  }
  if (alternate === null) {
    // No else: the fall-through value of the target is the target itself.
    return pairs(then.value, then.target, l, r);
  }
  const otherwise = outcome(only(alternate), text);
  return (
    otherwise?.kind === "assign" &&
    otherwise.target === then.target &&
    pairs(then.value, otherwise.value, l, r)
  );
}

/**
 * Whether the comparison `compare` (a boundary operator) is a clamp. `parent` is the node that
 * holds it (as `test`), `grandparent` the one that holds the parent.
 */
export function isClamp(
  compare: Node,
  parent: Node | undefined,
  grandparent: Node | undefined,
  text: string,
): boolean {
  if (compare.type !== "BinaryExpression" || compare.left.type === "PrivateName") {
    return false;
  }
  const l = plain(compare.left, text);
  const r = plain(compare.right, text);
  if (l === null || r === null || l === r || parent === undefined) {
    return false;
  }
  if (parent.type === "ConditionalExpression" && parent.test === compare) {
    const a = plain(parent.consequent, text);
    const b = plain(parent.alternate, text);
    return a !== null && b !== null && pairs(a, b, l, r);
  }
  return parent.type === "IfStatement" && parent.test === compare
    ? ifClamp(parent, grandparent, l, r, text)
    : false;
}
