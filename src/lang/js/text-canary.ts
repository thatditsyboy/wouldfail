/**
 * The text canary (R-PM2 as ruled in PLAN §3.6.21, P3-W2): a behaviour-preserving edit that a
 * TS/JS transform keeps, applied at every mutated anchor of a file in one canary run. A test that
 * reads its function's source text (to compare it with what it saw at baseline) sees the edit
 * and kills the canary; a test that only runs the code cannot tell it from the original.
 *
 * The edits, in order of preference for an anchor:
 * - a comparison between two side-effect-free operands written mirrored (`a > b` → `b < a`,
 *   `a === b` → `b === a`): esbuild, oxc and Babel print operators and operand order as written;
 *   also a plain member read against a literal (`p.w <= 40` → `40 >= p.w`, PE-52): the literal
 *   runs no getter or coercion hook, so the member side's effects run once, in the same order;
 * - where no type checker runs (`wrap`), a plain identifier read written `(0, x)`, which every
 *   transform keeps. TypeScript itself rejects it (TS2695), so it is off for TS under jest;
 *   there a read of a name the file binds, in a slot TypeScript does not narrow on, is written
 *   `(x === x ? x : x)` instead (PE-52).
 * Comments, hex literals and `!0` are never used: transforms normalise or drop them (B2). An
 * anchor with neither form is left as it is.
 */
import type { Node } from "@babel/types";
import { parseJs } from "./parse.ts";

const MIRROR: Readonly<Record<string, string>> = {
  "<": ">",
  ">": "<",
  "<=": ">=",
  ">=": "<=",
  "==": "==",
  "!=": "!=",
  "===": "===",
  "!==": "!==",
};

type Walkable = Node & Record<string, unknown>;

export interface CanaryAnchor {
  /** 1-based lines of the mutated anchor. */
  readonly line: number;
  readonly endLine: number;
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** 0 = comparison, 1 = literal: lower wins for an anchor. */
  readonly rank: number;
  readonly line: number;
  readonly endLine: number;
}

/** Operands whose evaluation has no side effect, so swapping their order changes nothing. */
function pure(node: Walkable): boolean {
  switch (node.type) {
    case "Identifier":
    case "NumericLiteral":
    case "StringLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "ThisExpression":
      return true;
    case "TemplateLiteral":
      return (node["expressions"] as unknown[]).length === 0;
    case "UnaryExpression":
      return (
        (node["operator"] === "-" || node["operator"] === "+") &&
        (node["argument"] as Walkable).type === "NumericLiteral"
      );
    default:
      return false;
  }
}

/** A literal operand: no read, no getter, no coercion hook. */
function literal(node: Walkable): boolean {
  return pure(node) && node.type !== "Identifier" && node.type !== "ThisExpression";
}

/** `a.b.c` or `this.x`: non-computed, no call or optional link anywhere in the chain. */
function memberRead(node: Walkable): boolean {
  if (node.type !== "MemberExpression" || node["computed"] === true) {
    return false;
  }
  const object = node["object"] as Walkable;
  return object.type === "Identifier" || object.type === "ThisExpression" || memberRead(object);
}

function lines(node: Walkable): { line: number; endLine: number } {
  return { line: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0 };
}

function comparisonEdit(node: Walkable, text: string): Edit | null {
  const mirror = MIRROR[node["operator"] as string];
  const left = node["left"] as Walkable;
  const right = node["right"] as Walkable;
  // PE-52 (member mirror): a plain member read (`p.weight`, `this.max`) may run a getter or a
  // Symbol.toPrimitive, so it may only be swapped with a literal, which has neither: one side
  // with effects, run once, in the same order. Anything else is not mirrored.
  const ok =
    (pure(left) && pure(right)) ||
    (literal(left) && memberRead(right)) ||
    (memberRead(left) && literal(right));
  if (mirror === undefined || !ok) {
    return null;
  }
  const l = text.slice(left.start ?? 0, left.end ?? 0);
  const r = text.slice(right.start ?? 0, right.end ?? 0);
  return {
    start: left.start ?? 0,
    end: right.end ?? 0,
    text: `${r} ${mirror} ${l}`,
    rank: 0,
    ...lines(node),
  };
}

/** Where an identifier is a plain value read, so `(0, x)` evaluates to the same value. */
const VALUE_SLOTS: Readonly<Record<string, ReadonlySet<string>>> = {
  BinaryExpression: new Set(["left", "right"]),
  LogicalExpression: new Set(["left", "right"]),
  ReturnStatement: new Set(["argument"]),
  CallExpression: new Set(["arguments"]),
  NewExpression: new Set(["arguments"]),
  VariableDeclarator: new Set(["init"]),
  ConditionalExpression: new Set(["test", "consequent", "alternate"]),
  ArrayExpression: new Set(["elements"]),
  AssignmentExpression: new Set(["right"]),
  TemplateLiteral: new Set(["expressions"]),
};

function wrapEdit(node: Walkable, parent: Walkable | null, key: string): Edit | null {
  if (node.type !== "Identifier" || parent === null || !VALUE_SLOTS[parent.type]?.has(key)) {
    return null;
  }
  return {
    start: node.start ?? 0,
    end: node.end ?? 0,
    text: `(0, ${node["name"] as string})`,
    rank: 1,
    ...lines(node),
  };
}

type Visit = [Walkable, boolean, Walkable | null, string];

function* walk(
  node: Walkable,
  inType: boolean,
  parent: Walkable | null,
  at: string,
): Generator<Visit> {
  yield [node, inType, parent, at];
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "extra" || key.endsWith("Comments") || key === "comments") {
      continue;
    }
    const childInType =
      inType || node.type.startsWith("TS") || key === "typeAnnotation" || key === "returnType";
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (item !== null && typeof item === "object" && typeof item.type === "string") {
        yield* walk(item as Walkable, childInType, node, key);
      }
    }
  }
}

/** The arithmetic operators whose operands may be written `(x === x ? x : x)`. */
const ARITHMETIC = new Set(["+", "-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"]);

/**
 * Where TypeScript does not narrow on a value, so `(x === x ? x : x)` types as `x` does (PE-52):
 * a return value, an initial value, an assignment's right side, an arithmetic operand, an array
 * element. Never a condition, the left of `&&`/`||`/`??`, a comparison or a call argument.
 */
function ternarySlot(parent: Walkable, key: string): boolean {
  switch (parent.type) {
    case "ReturnStatement":
      return key === "argument";
    case "VariableDeclarator":
      return key === "init";
    case "AssignmentExpression":
      return key === "right";
    case "BinaryExpression":
      return ARITHMETIC.has(parent["operator"] as string);
    case "ArrayExpression":
      return key === "elements";
    default:
      return false;
  }
}

/**
 * PE-52, where `(0, x)` is off (TS under jest: TypeScript rejects it, TS2695): a read of a name
 * the file itself binds written `(x === x ? x : x)`. Transforms keep the conditional, and the
 * value is x whatever x is (for NaN the comparison is false and the other branch is x as well).
 * A name that is not bound at module level or in the read's own function chain may be a global
 * with a getter, read three more times: never (PE-54 item 4).
 */
function ternaryEdit(
  node: Walkable,
  parent: Walkable | null,
  key: string,
  bound: ReadonlySet<Walkable>,
): Edit | null {
  if (node.type !== "Identifier" || parent === null || !ternarySlot(parent, key)) {
    return null;
  }
  const name = node["name"] as string;
  if (!bound.has(node)) {
    return null;
  }
  return {
    start: node.start ?? 0,
    end: node.end ?? 0,
    text: `(${name} === ${name} ? ${name} : ${name})`,
    rank: 1,
    ...lines(node),
  };
}

/** Every name a binding pattern introduces (`a`, `{ a, b: c }`, `[a, ...b]`, `a = 1`). */
function patternNames(node: Walkable | null | undefined, out: Set<string>): void {
  if (node === null || node === undefined) {
    return;
  }
  switch (node.type) {
    case "Identifier":
      out.add(node["name"] as string);
      return;
    case "ObjectPattern":
      for (const p of node["properties"] as Walkable[]) {
        patternNames((p.type === "RestElement" ? p["argument"] : p["value"]) as Walkable, out);
      }
      return;
    case "ArrayPattern":
      for (const e of node["elements"] as Array<Walkable | null>) {
        patternNames(e, out);
      }
      return;
    case "AssignmentPattern":
      patternNames(node["left"] as Walkable, out);
      return;
    case "RestElement":
      patternNames(node["argument"] as Walkable, out);
      return;
    case "TSParameterProperty":
      patternNames(node["parameter"] as Walkable, out);
      return;
    default:
      return;
  }
}

/** Where a new function scope starts. */
const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassMethod",
  "ClassPrivateMethod",
  "ObjectMethod",
]);

/** The AST children of a node, in source order (the keys `walk` follows). */
function children(node: Walkable): Walkable[] {
  const out: Walkable[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "extra" || key.endsWith("Comments") || key === "comments") {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== null && typeof item === "object" && typeof item.type === "string") {
        out.push(item as Walkable);
      }
    }
  }
  return out;
}

/**
 * The names one scope (the program, or one function) binds itself: imports, declarations,
 * parameters, catch clauses, but nothing inside a nested function. A function declaration's
 * name belongs to the scope that holds it, a function expression's own name to itself. Block
 * scopes count as their function's: a `let` read outside its block is a ReferenceError either way.
 */
function ownNames(scope: Walkable): Set<string> {
  const out = new Set<string>();
  if (scope.type === "FunctionExpression") {
    patternNames(scope["id"] as Walkable, out);
  }
  for (const p of (scope["params"] as Walkable[] | undefined) ?? []) {
    patternNames(p, out);
  }
  const visit = (node: Walkable, top: boolean): void => {
    if (!top && FUNCTIONS.has(node.type)) {
      if (node.type === "FunctionDeclaration") {
        patternNames(node["id"] as Walkable, out);
      }
      return;
    }
    switch (node.type) {
      case "VariableDeclarator":
        patternNames(node["id"] as Walkable, out);
        break;
      case "ClassDeclaration":
        patternNames(node["id"] as Walkable, out);
        break;
      case "ImportSpecifier":
      case "ImportDefaultSpecifier":
      case "ImportNamespaceSpecifier":
        patternNames(node["local"] as Walkable, out);
        break;
      case "CatchClause":
        patternNames(node["param"] as Walkable, out);
        break;
      default:
        break;
    }
    for (const child of children(node)) {
      visit(child, false);
    }
  };
  visit(scope, true);
  return out;
}

/**
 * The identifier nodes whose name is bound at module level or in a function that encloses them
 * (PE-54 item 4): a name bound only in some other function is, where it is read, a global.
 */
function boundReads(program: Walkable): Set<Walkable> {
  const out = new Set<Walkable>();
  const visit = (node: Walkable, chain: ReadonlyArray<ReadonlySet<string>>): void => {
    const here =
      node.type === "Program" || FUNCTIONS.has(node.type) ? [...chain, ownNames(node)] : chain;
    if (node.type === "Identifier" && here.some((names) => names.has(node["name"] as string))) {
      out.add(node);
    }
    for (const child of children(node)) {
      visit(child, here);
    }
  };
  visit(program, []);
  return out;
}

function candidates(program: Walkable, text: string, wrap: boolean): Edit[] {
  const out: Edit[] = [];
  const bound = wrap ? new Set<Walkable>() : boundReads(program);
  for (const [node, inType, parent, key] of walk(program, false, null, "")) {
    if (inType) {
      continue;
    }
    const edit =
      node.type === "BinaryExpression"
        ? comparisonEdit(node, text)
        : wrap
          ? wrapEdit(node, parent, key)
          : ternaryEdit(node, parent, key, bound);
    if (edit !== null) {
      out.push(edit);
    }
  }
  return out;
}

/** Drops edits that overlap an earlier-kept one (a literal inside a mirrored comparison). */
function disjoint(edits: readonly Edit[]): Edit[] {
  const kept: Edit[] = [];
  for (const e of [...edits].sort((a, b) => a.rank - b.rank || a.start - b.start)) {
    if (kept.every((k) => e.end <= k.start || e.start >= k.end)) {
      kept.push(e);
    }
  }
  return kept;
}

/**
 * The text-canary edit of one file: at most one edit per anchor (the first comparison on its
 * lines, else the first identifier read when `wrap` is on). Returns the edited text and how many anchors got an
 * edit; `null` when the file does not parse.
 */
export function textCanaryText(
  path: string,
  text: string,
  anchors: readonly CanaryAnchor[],
  options: { readonly wrap: boolean },
): { readonly text: string; readonly edited: number } | null {
  const parsed = parseJs(path, text);
  if (parsed.kind !== "ok") {
    return null;
  }
  const all = candidates(parsed.ast.program as unknown as Walkable, text, options.wrap);
  const chosen: Edit[] = [];
  let edited = 0;
  for (const anchor of anchors) {
    const inside = all.filter((e) => e.line >= anchor.line && e.endLine <= anchor.endLine);
    const pick = [...inside].sort((a, b) => a.rank - b.rank || a.start - b.start)[0];
    if (pick !== undefined) {
      edited++;
      chosen.push(pick);
    }
  }
  const edits = disjoint([...new Set(chosen)]).sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) {
    out = `${out.slice(0, e.start)}${e.text}${out.slice(e.end)}`;
  }
  return { text: out, edited };
}
