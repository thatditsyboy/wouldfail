/**
 * Pieces of a JS/TS test entity (facts.ts): titles, body tokens and shapes, chain markers and
 * runtime skips. Pure functions of the source text and a node.
 */
import type { CallExpression, Node } from "@babel/types";
import { type LineIndex, lineOf } from "../../core/lines.ts";
import type { MarkerFact } from "../../core/test-facts.ts";
import {
  type CommentRanges,
  capText,
  memberPath,
  normalText,
  propertyName,
  stringValue,
  tokensOf,
  unwrap,
  withoutComments,
} from "./ast-util.ts";
import { conditionOf, type TestCallShape } from "./test-calls.ts";

const LITERAL_TOKEN = /^(?:"|\d|true$|false$|null$|undefined$)/;

/** The source text a fact is read from. */
export interface TextSource {
  readonly source: string;
  readonly index: LineIndex;
  readonly comments: CommentRanges;
}

export const lineAt = (state: TextSource, node: Node): number =>
  lineOf(state.index, node.start ?? 0);
export const textOf = (state: TextSource, node: Node): string =>
  normalText(state.source, node, state.comments);

export function paramNames(fn: Node | null): string[] {
  const params = (fn as { params?: Node[] } | null)?.params ?? [];
  return params.map((p) => {
    const n = p.type === "AssignmentPattern" ? p.left : p;
    return n.type === "Identifier" ? n.name : "";
  });
}

/** `ctx` for `(ctx) => ...`, `skip` for `({ skip }) => ...`; node:test's `t` and mocha's `this`. */
export function skipHandles(fn: Node | null): Set<string> {
  const out = new Set<string>(["this"]);
  const first = (fn as { params?: Node[] } | null)?.params?.[0];
  if (first?.type === "Identifier") {
    out.add(first.name);
  } else if (first?.type === "ObjectPattern") {
    for (const prop of first.properties) {
      if (
        prop.type === "ObjectProperty" &&
        prop.key.type === "Identifier" &&
        prop.key.name === "skip"
      ) {
        out.add(prop.value.type === "Identifier" ? `=${prop.value.name}` : "=skip");
      }
    }
  }
  return out;
}

export function titleOf(state: TextSource, node: Node | null): string {
  if (node === null) {
    return "";
  }
  const n = unwrap(node);
  if (n.type === "TemplateLiteral") {
    return n.quasis.map((q) => q.value.cooked ?? q.value.raw).join("\u0024{}");
  }
  return stringValue(n) ?? textOf(state, n);
}

export function bodyTokens(state: TextSource, fn: Node | null): string[] {
  const body = (fn as { body?: Node } | null)?.body;
  if (body === undefined) {
    return [];
  }
  return tokensOf(withoutComments(state.source, body.start ?? 0, body.end ?? 0, state.comments));
}

export function shapeOf(tokens: readonly string[], params: readonly string[]): string[] {
  const table = new Set(params);
  return tokens.map((t) => (LITERAL_TOKEN.test(t) || table.has(t) ? "_" : t));
}

export function chainMarkers(
  state: TextSource,
  call: CallExpression,
  shape: TestCallShape,
): MarkerFact[] {
  return shape.markers.map((m) => ({
    line: lineAt(state, call),
    kind: m.kind,
    condition: m.kind === "skipIf" || m.kind === "runIf" ? conditionOf(m.condition) : null,
    text: capText(textOf(state, call.callee)),
  }));
}

/** `ctx.skip()` or a destructured `skip()` through one of the test function's handles. */
export function runtimeSkip(call: CallExpression, handles: ReadonlySet<string>): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === "Identifier") {
    return handles.has(`=${callee.name}`);
  }
  const object = callee.type === "MemberExpression" ? memberPath(callee.object) : null;
  return propertyName(callee) === "skip" && object !== null && handles.has(object);
}
