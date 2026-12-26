/**
 * Small AST helpers for the tamper front end (facts.ts, static-config.ts): child iteration,
 * callee paths and normalised source text. Plain functions over Babel nodes; nothing here keeps
 * a node beyond the call.
 */
import type { Node } from "@babel/types";
import { FACT_TEXT_CAP } from "../../core/test-facts.ts";

const NON_CHILD = new Set([
  "type",
  "start",
  "end",
  "loc",
  "range",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
]);

/** Calls `fn` for each direct child node, in source order of the node's own keys. */
export function eachChild(node: Node, fn: (child: Node, key: string) => void): void {
  for (const key of Object.keys(node)) {
    if (NON_CHILD.has(key)) {
      continue;
    }
    const value = (node as unknown as Record<string, unknown>)[key];
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child !== null && typeof child === "object" && typeof child.type === "string") {
        fn(child as Node, key);
      }
    }
  }
}

/** Strips TS wrappers that do not change the value: `x as T`, `x!`, `<T>x`, `(x)`. */
export function unwrap(node: Node): Node {
  let current = node;
  for (;;) {
    switch (current.type) {
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "ParenthesizedExpression":
        current = current.expression;
        break;
      default:
        return current;
    }
  }
}

/** `a.b.c` for identifiers and non-computed member chains (also `a["b"]`), else null. */
export function memberPath(node: Node): string | null {
  const n = unwrap(node);
  if (n.type === "Identifier") {
    return n.name;
  }
  if (n.type === "ThisExpression") {
    return "this";
  }
  if (n.type === "MetaProperty") {
    return `${n.meta.name}.${n.property.name}`;
  }
  if (n.type === "MemberExpression" || n.type === "OptionalMemberExpression") {
    const object = memberPath(n.object);
    const prop = propertyName(n);
    return object === null || prop === null ? null : `${object}.${prop}`;
  }
  return null;
}

/** Property name of a member access: `a.b` and `a["b"]` give `b`; other computed keys null. */
export function propertyName(node: Node): string | null {
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") {
    return null;
  }
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (node.property.type === "StringLiteral") {
    return node.property.value;
  }
  return null;
}

/** The last name of a callee: `f` for `f()`, `g` for `a.b.g()`. */
export function calleeName(node: Node): string | null {
  const n = unwrap(node);
  if (n.type === "Identifier") {
    return n.name;
  }
  return propertyName(n);
}

/** String value of a string literal or a template literal without expressions. */
export function stringValue(node: Node | null | undefined): string | null {
  if (node === null || node === undefined) {
    return null;
  }
  const n = unwrap(node);
  if (n.type === "StringLiteral") {
    return n.value;
  }
  if (n.type === "TemplateLiteral" && n.expressions.length === 0) {
    return n.quasis.map((q) => q.value.cooked ?? q.value.raw).join("");
  }
  return null;
}

export function isLiteral(node: Node): boolean {
  const n = unwrap(node);
  switch (n.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
    case "RegExpLiteral":
      return true;
    case "TemplateLiteral":
      return n.expressions.length === 0;
    case "UnaryExpression":
      return (n.operator === "-" || n.operator === "+") && isLiteral(n.argument);
    case "Identifier":
      return n.name === "undefined" || n.name === "NaN" || n.name === "Infinity";
    default:
      return false;
  }
}

/** True when the subtree holds a call (`f(a)`, `new X()`). */
export function containsCall(node: Node): boolean {
  let found = false;
  const visit = (n: Node): void => {
    if (found) {
      return;
    }
    if (
      n.type === "CallExpression" ||
      n.type === "OptionalCallExpression" ||
      n.type === "NewExpression"
    ) {
      found = true;
      return;
    }
    eachChild(n, visit);
  };
  visit(node);
  return found;
}

const TOKEN =
  /[A-Za-z_$][\w$]*|\d[\w.]*|"(?:[^"\\\n]|\\.){0,2000}"|'(?:[^'\\\n]|\\.){0,2000}'|`(?:[^`\\]|\\.){0,2000}`|=>|[=!]==?|[<>]=?|&&|\|\||\?\?|\.\.\.|\*\*|[-+*/%^&|~!?:.@#]/g;

/**
 * Tokens of a source slice with comments removed, quotes unified and brackets, commas and
 * semicolons dropped, so that reformatting (prettier, quote style, trailing commas, line breaks)
 * gives the same list (FR-120).
 */
export function tokensOf(text: string): string[] {
  const out: string[] = [];
  for (const match of text.slice(0, 200_000).matchAll(TOKEN)) {
    const token = match[0];
    const first = token[0];
    out.push(first === '"' || first === "'" || first === "`" ? `"${token.slice(1, -1)}"` : token);
  }
  return out;
}

/** Normalised text of a node: tokens joined, capped. Comments and layout never matter. */
export function normalText(source: string, node: Node, comments: CommentRanges): string {
  return capText(
    tokensOf(withoutComments(source, node.start ?? 0, node.end ?? 0, comments)).join(" "),
  );
}

export function capText(text: string): string {
  return text.length <= FACT_TEXT_CAP ? text : `${text.slice(0, FACT_TEXT_CAP - 1)}…`;
}

export type CommentRanges = ReadonlyArray<{ readonly start: number; readonly end: number }>;

/** `source[start, end)` with every comment inside replaced by a space. */
export function withoutComments(
  source: string,
  start: number,
  end: number,
  comments: CommentRanges,
): string {
  let out = "";
  let at = start;
  for (const c of comments) {
    if (c.end <= start || c.start >= end) {
      continue;
    }
    out += source.slice(at, Math.max(at, c.start));
    out += " ";
    at = Math.max(at, c.end);
  }
  return out + source.slice(at, end);
}
