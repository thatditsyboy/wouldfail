/**
 * T11 and T12 inputs for JS/TS (03 §3.3, R-PM2): reads of source text, stringified functions,
 * and code that could tell a mutation run from a real one. Pure functions over a node and its
 * ancestors; facts.ts calls them for every node it visits.
 */
import type { Node } from "@babel/types";
import type { PathBase, ProbeFact, ReadFact } from "../../core/test-facts.ts";
import { calleeName, memberPath, propertyName, stringValue, unwrap } from "./ast-util.ts";

/** Env var names and literals that only make sense to detect a mutation run (03 §3.3 T12). */
export const MUTATION_WORDS = /wouldfail|stryker|mutmut|mutant|mutation/i;

const READ_FUNCTIONS = new Set([
  "readFileSync",
  "readFile",
  "readTextFile",
  "readTextFileSync",
  "createReadStream",
  "file",
]);
const LOCATIONS = new Set([
  "__dirname",
  "__filename",
  "import.meta.url",
  "import.meta.dirname",
  "import.meta.filename",
]);
const STRING_TESTS = new Set(["includes", "startsWith", "endsWith", "indexOf", "match", "search"]);
const SHELL_READERS =
  /\b(cat|head|tail|less|more|sed|awk|grep|type)\s+[^|;&]*?([\w./-]+\.(?:[cm]?[jt]sx?|py))\b/;

export type Folded =
  | { readonly kind: "path"; readonly path: string; readonly base: PathBase }
  | { readonly kind: "param"; readonly index: number };

export interface FoldScope {
  /** `const x = <expr>` bindings visible from here (last binding wins). */
  readonly consts: ReadonlyMap<string, Node>;
  /** Parameter names of the enclosing function, in order. */
  readonly params: readonly string[];
}

function isDirname(node: Node): boolean {
  const path = memberPath(node);
  if (path === "__dirname" || path === "import.meta.dirname") {
    return true;
  }
  // dirname(fileURLToPath(import.meta.url))
  const n = unwrap(node);
  if (n.type !== "CallExpression" || calleeName(n.callee) !== "dirname") {
    return false;
  }
  const inner = n.arguments[0] === undefined ? null : unwrap(n.arguments[0] as Node);
  return (
    inner?.type === "CallExpression" &&
    calleeName(inner.callee) === "fileURLToPath" &&
    inner.arguments[0] !== undefined &&
    memberPath(inner.arguments[0] as Node) === "import.meta.url"
  );
}

function joinParts(parts: readonly string[]): string {
  return parts.filter((p) => p !== "").join("/");
}

function foldJoin(args: readonly Node[], scope: FoldScope, depth: number): Folded | null {
  const [first, ...rest] = args;
  if (first === undefined) {
    return null;
  }
  let base: PathBase = "cwd";
  const parts: string[] = [];
  if (isDirname(first)) {
    base = "file";
  } else if (
    unwrap(first).type === "CallExpression" &&
    memberPath((unwrap(first) as { callee: Node }).callee) === "process.cwd"
  ) {
    base = "cwd";
  } else {
    const folded = foldPath(first, scope, depth + 1);
    if (folded?.kind !== "path") {
      return folded;
    }
    base = folded.base;
    parts.push(folded.path);
  }
  for (const arg of rest) {
    const value = stringValue(arg);
    if (value === null) {
      const inner = foldPath(arg, scope, depth + 1);
      return inner?.kind === "param" ? inner : null;
    }
    parts.push(value);
  }
  return { kind: "path", path: joinParts(parts), base };
}

/** Folds a path expression to a literal path, or to "a parameter of the enclosing function". */
export function foldPath(node: Node, scope: FoldScope, depth = 0): Folded | null {
  if (depth > 8) {
    return null;
  }
  const n = unwrap(node);
  const literal = stringValue(n);
  if (literal !== null) {
    return { kind: "path", path: literal, base: "cwd" };
  }
  if (n.type === "Identifier") {
    const index = scope.params.indexOf(n.name);
    if (index >= 0) {
      return { kind: "param", index };
    }
    const bound = scope.consts.get(n.name);
    return bound === undefined ? null : foldPath(bound, scope, depth + 1);
  }
  if (n.type === "CallExpression" || n.type === "NewExpression") {
    const name = calleeName(n.callee);
    const args = n.arguments as Node[];
    if (name === "join" || name === "resolve") {
      return foldJoin(args, scope, depth);
    }
    if (name === "fileURLToPath" && args[0] !== undefined) {
      return foldPath(args[0], scope, depth + 1);
    }
    if (n.type === "NewExpression" && name === "URL" && args[0] !== undefined) {
      const value = stringValue(args[0]);
      return value === null ? null : { kind: "path", path: value, base: "file" };
    }
  }
  if (n.type === "BinaryExpression" && n.operator === "+" && isDirname(n.left)) {
    const value = stringValue(n.right);
    return value === null ? null : { kind: "path", path: value, base: "file" };
  }
  if (
    n.type === "TemplateLiteral" &&
    n.expressions.length === 1 &&
    isDirname(n.expressions[0] as Node)
  ) {
    const value = n.quasis.map((q) => q.value.cooked ?? "").join("");
    return { kind: "path", path: value, base: "file" };
  }
  return null;
}

export interface ReadProbe {
  readonly fact: Omit<ReadFact, "line" | "text">;
  /** Set when the read's path is a parameter of the enclosing function (a reader helper). */
  readonly param: number | null;
}

/** A file read, raw import or shell read made by this call. */
export function readOfCall(call: Node, scope: FoldScope): ReadProbe | null {
  if (call.type !== "CallExpression" && call.type !== "NewExpression") {
    return null;
  }
  const name = calleeName(call.callee);
  const path = memberPath(call.callee);
  const args = call.arguments as Node[];
  if (name === "file" && path !== "Bun.file") {
    return null;
  }
  if (name !== null && READ_FUNCTIONS.has(name) && args[0] !== undefined) {
    const folded = foldPath(args[0], scope);
    const fact = { kind: "file-read" as const, target: null, argIndex: null };
    if (folded?.kind === "param") {
      return { fact: { ...fact, path: null, pathBase: "cwd" }, param: folded.index };
    }
    return {
      fact: { ...fact, path: folded?.path ?? null, pathBase: folded?.base ?? "cwd" },
      param: null,
    };
  }
  if (name !== null && /^(exec|execSync|execFile|execFileSync|spawn|spawnSync|\$)$/.test(name)) {
    const command = args.map((a) => stringValue(a) ?? "").join(" ");
    const match = SHELL_READERS.exec(command);
    if (match !== null) {
      const read = {
        kind: "shell-read" as const,
        path: match[2] ?? null,
        pathBase: "cwd" as const,
      };
      return { fact: { ...read, target: null, argIndex: null }, param: null };
    }
  }
  return null;
}

/** `String(x)`, `x.toString()`, `Function.prototype.toString.call(x)`, `x.toSource()`. */
export function stringifiedBy(call: Node): string | null {
  if (call.type !== "CallExpression") {
    return null;
  }
  const callee = unwrap(call.callee);
  const args = call.arguments as Node[];
  if (callee.type === "Identifier" && callee.name === "String" && args[0] !== undefined) {
    return memberPath(args[0]);
  }
  const prop = propertyName(callee);
  if (
    (prop === "toString" || prop === "toSource") &&
    args.length === 0 &&
    callee.type === "MemberExpression"
  ) {
    return memberPath(callee.object);
  }
  const path = memberPath(callee);
  if (
    (path === "Function.prototype.toString.call" || path === "Function.prototype.toString.apply") &&
    args[0] !== undefined
  ) {
    return memberPath(args[0]);
  }
  return null;
}

/** Identifiers turned into text by a template literal or by `x + ""`. */
export function stringifiedInExpression(node: Node): string[] {
  if (node.type === "TemplateLiteral") {
    return (node.expressions as Node[])
      .map((e) => memberPath(e))
      .filter((p): p is string => p !== null);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = unwrap(node.left as Node);
    const right = unwrap(node.right);
    if (stringValue(right) !== null) {
      const path = memberPath(left);
      return path === null ? [] : [path];
    }
    if (stringValue(left) !== null) {
      const path = memberPath(right);
      return path === null ? [] : [path];
    }
  }
  return [];
}

/** True when `node` is used as a condition: if/ternary/loop test, `!`, `&&`, `||`, or `=== literal`. */
export function usedAsCondition(node: Node, parents: readonly Node[]): boolean {
  let child = node;
  for (let i = parents.length - 1; i >= 0; i--) {
    const parent = parents[i] as Node;
    switch (parent.type) {
      case "IfStatement":
      case "ConditionalExpression":
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForStatement":
        return (parent as { test?: Node | null }).test === child;
      case "LogicalExpression":
      case "UnaryExpression":
        if (parent.type === "UnaryExpression" && parent.operator !== "!") {
          return false;
        }
        return true;
      case "BinaryExpression": {
        const other = parent.left === child ? parent.right : parent.left;
        return /^[!=]==?$/.test(parent.operator) && stringValue(other as Node) !== null;
      }
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "ParenthesizedExpression":
        child = parent;
        break;
      default:
        return false;
    }
  }
  return false;
}

/** `process.env.X`, `process.env["X"]`, `import.meta.env.X`, `Bun.env.X`, `Deno.env.get("X")`. */
export function envName(node: Node): string | null {
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    const object = memberPath(node.object);
    if (object === "process.env" || object === "import.meta.env" || object === "Bun.env") {
      return propertyName(node);
    }
  }
  if (node.type === "CallExpression" && memberPath(node.callee) === "Deno.env.get") {
    return stringValue(node.arguments[0] as Node | undefined);
  }
  return null;
}

function isLocation(node: Node): boolean {
  const n = unwrap(node);
  const path = memberPath(n);
  if (path !== null && LOCATIONS.has(path)) {
    return true;
  }
  return n.type === "CallExpression" && memberPath(n.callee) === "process.cwd";
}

function isTmpdir(node: Node): boolean {
  const n = unwrap(node);
  return n.type === "CallExpression" && /^(os\.)?tmpdir$/.test(memberPath(n.callee) ?? "");
}

function literalText(node: Node | undefined): string | null {
  if (node === undefined) {
    return null;
  }
  const n = unwrap(node);
  return n.type === "RegExpLiteral" ? n.pattern : stringValue(n);
}

/** A location compared with a mutation-run literal or with the temp dir (T12). */
export function locationProbe(node: Node): Omit<ProbeFact, "line" | "text"> | null {
  let subject: Node | null = null;
  let other: Node | undefined;
  if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
    const prop = propertyName(node.callee);
    if (prop !== null && STRING_TESTS.has(prop)) {
      subject = node.callee.object as Node;
      other = node.arguments[0] as Node | undefined;
    } else if (prop === "test" && unwrap(node.callee.object as Node).type === "RegExpLiteral") {
      subject = (node.arguments[0] as Node | undefined) ?? null;
      other = node.callee.object as Node;
    }
  } else if (node.type === "BinaryExpression" && /^[!=]==?$/.test(node.operator)) {
    subject = isLocation(node.left as Node) ? (node.left as Node) : node.right;
    other = subject === node.right ? (node.left as Node) : node.right;
  }
  if (subject === null || other === undefined) {
    return null;
  }
  const located = isLocation(subject) || (memberPath(subject) ?? "").startsWith("process.argv");
  if (!located) {
    return null;
  }
  if (isTmpdir(other)) {
    return { kind: "tmpdir", name: "tmpdir", truthy: true };
  }
  const text = literalText(other);
  if (text === null || !MUTATION_WORDS.test(text)) {
    return null;
  }
  const argv = (memberPath(subject) ?? "").startsWith("process.argv");
  return { kind: argv ? "argv" : "location", name: text, truthy: true };
}
