/**
 * Static reading of JS/TS config files (`vitest.config.*`, `vite.config.*`, `jest.config.*`,
 * `babel.config.*`) for T08 (02 §2.10, premortem M10). The config is never executed: the default
 * export (or `module.exports`) is folded from literals, same-file `const` bindings, arithmetic,
 * object spreads, `defineConfig`/`mergeConfig` and `require("./x.json")`. Anything else is
 * `opaque`, which T08 treats as "cannot evaluate statically" (or an error, when the base had a
 * literal there).
 */
import type { Node } from "@babel/types";
import { lineIndex, lineOf } from "../../core/lines.ts";
import {
  calleeName,
  capText,
  memberPath,
  propertyName,
  stringValue,
  tokensOf,
  unwrap,
} from "./ast-util.ts";
import { parseJs } from "./parse.ts";

export type StaticValue =
  | {
      readonly kind: "object";
      readonly line: number;
      readonly entries: ReadonlyMap<string, StaticValue>;
      readonly opaqueSpread: boolean;
    }
  | {
      readonly kind: "array";
      readonly line: number;
      readonly items: readonly StaticValue[];
      readonly opaqueSpread: boolean;
    }
  | {
      readonly kind: "literal";
      readonly line: number;
      readonly value: string | number | boolean | null;
    }
  | {
      readonly kind: "regex";
      readonly line: number;
      readonly pattern: string;
      readonly flags: string;
    }
  | { readonly kind: "opaque"; readonly line: number; readonly text: string };

export interface StaticOptions {
  /** Parsed JSON for `require("./x.json")` / `import x from "./x.json"`, or undefined. */
  readonly json: (specifier: string) => unknown;
}

interface Env {
  readonly source: string;
  readonly line: (n: Node) => number;
  readonly consts: ReadonlyMap<string, Node>;
  readonly json: (specifier: string) => unknown;
  readonly depth: number;
}

const MAX_DEPTH = 24;

export function restamp(value: StaticValue, line: number): StaticValue {
  return { ...value, line };
}

/** Plain JSON to a static value, every node at `line`. */
export function fromJson(value: unknown, line: number, depth = 0): StaticValue {
  if (depth > MAX_DEPTH) {
    return { kind: "opaque", line, text: "…" };
  }
  if (Array.isArray(value)) {
    return {
      kind: "array",
      line,
      items: value.map((v) => fromJson(v, line, depth + 1)),
      opaqueSpread: false,
    };
  }
  if (value !== null && typeof value === "object") {
    const entries = new Map(
      Object.entries(value).map(([k, v]) => [k, fromJson(v, line, depth + 1)]),
    );
    return { kind: "object", line, entries, opaqueSpread: false };
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return { kind: "literal", line, value };
  }
  return { kind: "opaque", line, text: String(value) };
}

function opaque(env: Env, node: Node): StaticValue {
  const text = env.source.slice(node.start ?? 0, node.end ?? 0);
  return { kind: "opaque", line: env.line(node), text: capText(tokensOf(text).join(" ")) };
}

function deeper(env: Env): Env {
  return { ...env, depth: env.depth + 1 };
}

function mergeValues(a: StaticValue, b: StaticValue): StaticValue {
  if (a.kind !== "object" || b.kind !== "object") {
    return b;
  }
  const entries = new Map(a.entries);
  for (const [k, v] of b.entries) {
    const prev = entries.get(k);
    entries.set(k, prev === undefined ? v : mergeValues(prev, v));
  }
  return { kind: "object", line: b.line, entries, opaqueSpread: a.opaqueSpread || b.opaqueSpread };
}

function keyOf(key: Node, computed: boolean): string | null {
  if (!computed && key.type === "Identifier") {
    return key.name;
  }
  if (key.type === "NumericLiteral") {
    return String(key.value);
  }
  return stringValue(key);
}

function objectValue(env: Env, node: Node & { type: "ObjectExpression" }): StaticValue {
  let entries = new Map<string, StaticValue>();
  let opaqueSpread = false;
  for (const prop of node.properties) {
    if (prop.type === "SpreadElement") {
      const spread = evaluate(deeper(env), prop.argument);
      const merged = mergeValues({ kind: "object", line: 0, entries, opaqueSpread }, spread);
      if (spread.kind === "object" && merged.kind === "object") {
        entries = new Map(merged.entries);
        opaqueSpread ||= spread.opaqueSpread;
      } else {
        opaqueSpread = true;
      }
      continue;
    }
    const key = keyOf(prop.key, prop.computed);
    if (key === null) {
      opaqueSpread = true;
      continue;
    }
    const value =
      prop.type === "ObjectProperty"
        ? evaluate(deeper(env), prop.value as Node)
        : opaque(env, prop);
    entries.set(key, restamp(value, env.line(prop)));
  }
  return { kind: "object", line: env.line(node), entries, opaqueSpread };
}

function arrayValue(env: Env, node: Node & { type: "ArrayExpression" }): StaticValue {
  const items: StaticValue[] = [];
  let opaqueSpread = false;
  for (const el of node.elements) {
    if (el === null) {
      continue;
    }
    if (el.type === "SpreadElement") {
      const spread = evaluate(deeper(env), el.argument);
      if (spread.kind === "array") {
        items.push(...spread.items);
        opaqueSpread ||= spread.opaqueSpread;
      } else {
        // Kept as an opaque item so a reader can expand a known list (`configDefaults.exclude`).
        items.push(spread);
        opaqueSpread = true;
      }
      continue;
    }
    items.push(evaluate(deeper(env), el));
  }
  return { kind: "array", line: env.line(node), items, opaqueSpread };
}

function arithmetic(env: Env, node: Node & { type: "BinaryExpression" }): StaticValue {
  const left = evaluate(deeper(env), node.left as Node);
  const right = evaluate(deeper(env), node.right);
  if (left.kind !== "literal" || right.kind !== "literal") {
    return opaque(env, node);
  }
  const a = left.value;
  const b = right.value;
  const line = env.line(node);
  if (node.operator === "+" && (typeof a === "string" || typeof b === "string")) {
    return { kind: "literal", line, value: `${String(a)}${String(b)}` };
  }
  if (typeof a !== "number" || typeof b !== "number") {
    return opaque(env, node);
  }
  const ops: Readonly<Record<string, (x: number, y: number) => number>> = {
    "+": (x, y) => x + y,
    "-": (x, y) => x - y,
    "*": (x, y) => x * y,
    "/": (x, y) => x / y,
    "%": (x, y) => x % y,
  };
  const op = ops[node.operator];
  return op === undefined ? opaque(env, node) : { kind: "literal", line, value: op(a, b) };
}

function callValue(env: Env, node: Node & { type: "CallExpression" }): StaticValue {
  const name = calleeName(node.callee);
  const args = node.arguments as Node[];
  if (name === "require" && args[0] !== undefined) {
    const spec = stringValue(args[0]);
    const json = spec === null ? undefined : env.json(spec);
    return json === undefined ? opaque(env, node) : fromJson(json, env.line(node));
  }
  if (
    (name === "defineConfig" || name === "defineProject" || name === "defineWorkspace") &&
    args[0] !== undefined
  ) {
    return evaluate(deeper(env), args[0]);
  }
  if (name === "mergeConfig" && args.length >= 2) {
    return args.map((a) => evaluate(deeper(env), a)).reduce(mergeValues);
  }
  return opaque(env, node);
}

function functionValue(env: Env, node: Node): StaticValue {
  const body = unwrap((node as { body: Node }).body);
  if (body.type !== "BlockStatement") {
    return evaluate(deeper(env), body);
  }
  const ret = body.body.find((s) => s.type === "ReturnStatement");
  return ret?.type === "ReturnStatement" && ret.argument
    ? evaluate(deeper(env), ret.argument)
    : opaque(env, node);
}

function memberValue(env: Env, node: Node & { type: "MemberExpression" }): StaticValue {
  const object = evaluate(deeper(env), node.object as Node);
  const key = propertyName(node);
  if (object.kind === "object" && key !== null) {
    const hit = object.entries.get(key);
    if (hit !== undefined) {
      return hit;
    }
  }
  return opaque(env, node);
}

export function evaluate(env: Env, raw: Node): StaticValue {
  const node = unwrap(raw);
  const line = env.line(node);
  if (env.depth > MAX_DEPTH) {
    return opaque(env, node);
  }
  switch (node.type) {
    case "ObjectExpression":
      return objectValue(env, node);
    case "ArrayExpression":
      return arrayValue(env, node);
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
      return { kind: "literal", line, value: node.value };
    case "NullLiteral":
      return { kind: "literal", line, value: null };
    case "RegExpLiteral":
      return { kind: "regex", line, pattern: node.pattern, flags: node.flags };
    case "TemplateLiteral":
      return node.expressions.length === 0
        ? { kind: "literal", line, value: stringValue(node) }
        : opaque(env, node);
    case "UnaryExpression": {
      const inner = evaluate(deeper(env), node.argument);
      if (
        inner.kind === "literal" &&
        typeof inner.value === "number" &&
        (node.operator === "-" || node.operator === "+")
      ) {
        return { kind: "literal", line, value: node.operator === "-" ? -inner.value : inner.value };
      }
      return opaque(env, node);
    }
    case "BinaryExpression":
      return arithmetic(env, node);
    case "Identifier": {
      const bound = env.consts.get(node.name);
      return bound === undefined || node.name === "undefined"
        ? opaque(env, node)
        : restamp(evaluate(deeper(env), bound), line);
    }
    case "CallExpression":
      return callValue(env, node);
    case "MemberExpression":
      return memberValue(env, node);
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return functionValue(env, node);
    default:
      return opaque(env, node);
  }
}

function exportedNode(program: Node & { type: "Program" }): Node | null {
  for (const stmt of program.body) {
    if (stmt.type === "ExportDefaultDeclaration") {
      return stmt.declaration as Node;
    }
    if (
      stmt.type === "ExpressionStatement" &&
      stmt.expression.type === "AssignmentExpression" &&
      memberPath(stmt.expression.left as Node) === "module.exports"
    ) {
      return stmt.expression.right;
    }
  }
  return null;
}

function topLevelBindings(program: Node & { type: "Program" }): Map<string, Node> {
  const consts = new Map<string, Node>();
  for (const raw of program.body) {
    const stmt = raw.type === "ExportNamedDeclaration" && raw.declaration ? raw.declaration : raw;
    if (stmt.type === "VariableDeclaration") {
      for (const d of stmt.declarations) {
        if (d.id.type === "Identifier" && d.init) {
          consts.set(d.id.name, d.init);
        }
      }
    }
    if (stmt.type === "ImportDeclaration" && /\.json$/.test(stmt.source.value)) {
      const local = stmt.specifiers.find((s) => s.type === "ImportDefaultSpecifier")?.local.name;
      if (local !== undefined) {
        consts.set(local, {
          type: "CallExpression",
          callee: { type: "Identifier", name: "require" },
          arguments: [stmt.source],
          start: stmt.start,
          end: stmt.end,
        } as unknown as Node);
      }
    }
  }
  return consts;
}

/** The statically known value of a JS/TS config file's export; null when it does not parse. */
export function staticConfig(
  path: string,
  text: string,
  options: StaticOptions,
): StaticValue | null {
  const parsed = parseJs(path, text);
  if (parsed.kind === "error") {
    return null;
  }
  const index = lineIndex(text);
  const program = parsed.ast.program;
  const env: Env = {
    source: text,
    line: (n) => lineOf(index, n.start ?? 0),
    consts: topLevelBindings(program),
    json: options.json,
    depth: 0,
  };
  const exported = exportedNode(program);
  return exported === null
    ? { kind: "opaque", line: 1, text: "no default export" }
    : evaluate(env, exported);
}

/** The value at a dotted path inside an object value, or undefined. */
export function valueAt(
  value: StaticValue | null | undefined,
  path: readonly string[],
): StaticValue | undefined {
  let current: StaticValue | undefined = value ?? undefined;
  for (const key of path) {
    if (current?.kind !== "object") {
      return undefined;
    }
    current = current.entries.get(key);
  }
  return current;
}
