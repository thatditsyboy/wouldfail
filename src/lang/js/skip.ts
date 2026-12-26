/**
 * Skip list (FR-11, 02 §2.4.1): logging calls, source assertions, imports, type-only code and
 * top-level literal constants. A skipped context yields no anchor at all; its call statement is
 * never deleted.
 */
import type { Node } from "@babel/types";

/** Built-in logging callee patterns (02 §2.4.1); config `skipCalls` adds to them. */
export const LOGGING_CALLS: readonly string[] = [
  "console.*",
  "logger.*",
  "log.*",
  "logging.*",
  "print",
  "debug",
];

/**
 * Dotted path of a callee made of identifiers and non-computed members (`console.log`,
 * `this.logger.info` → `logger.info`), or null for any other shape.
 */
export function calleePath(callee: Node): string | null {
  const parts: string[] = [];
  let node: Node = callee;
  for (;;) {
    if (node.type === "Identifier") {
      parts.unshift(node.name);
      break;
    }
    if (node.type === "ThisExpression") {
      break;
    }
    if (
      (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
      !node.computed &&
      node.property.type === "Identifier"
    ) {
      parts.unshift(node.property.name);
      node = node.object;
      continue;
    }
    return null;
  }
  return parts.length === 0 ? null : parts.join(".");
}

/**
 * `a.b` matches `a.b`; a final `*` matches one or more segments (`console.*` matches
 * `console.log` and `console.log.bind`); a `*` elsewhere matches exactly one segment.
 */
export function matchesCallee(path: string, pattern: string): boolean {
  const parts = path.split(".");
  const want = pattern.split(".");
  for (let i = 0; i < want.length; i++) {
    const w = want[i];
    if (w === "*" && i === want.length - 1) {
      return parts.length > i;
    }
    if (parts[i] === undefined || (w !== "*" && w !== parts[i])) {
      return false;
    }
  }
  return parts.length === want.length;
}

/** Exact assertion callees (PLAN §3.6.12 P2-W1): never "any name starting with assert". */
function isAssertionPath(path: string): boolean {
  return (
    path === "assert" ||
    path.startsWith("assert.") ||
    path === "console.assert" ||
    path === "invariant" ||
    path === "expect" ||
    path.startsWith("expect.")
  );
}

/**
 * A matcher chain on `expect(...)`: `expect(a).toBe(b)`, `expect(a).not.toBe(b)`. Only member
 * accesses are followed back to the `expect(...)` call, never another call in between.
 */
function isExpectChain(callee: Node): boolean {
  let current: Node = callee;
  while (current.type === "MemberExpression" || current.type === "OptionalMemberExpression") {
    current = current.object;
  }
  if (current.type !== "CallExpression" && current.type !== "OptionalCallExpression") {
    return false;
  }
  const path = calleePath(current.callee);
  return path === "expect" || (path?.startsWith("expect.") ?? false);
}

/**
 * Source assertions (02 §2.4.1 as amended by P2-W1): `assert(...)`, `assert.<method>(...)`,
 * `console.assert(...)`, `invariant(...)`, `expect(...)` and matcher chains on `expect(...)`.
 */
export function isAssertionCall(callee: Node): boolean {
  const path = calleePath(callee);
  return (path !== null && isAssertionPath(path)) || isExpectChain(callee);
}

export function isLoggingCall(callee: Node, patterns: readonly string[]): boolean {
  const path = calleePath(callee);
  return path !== null && patterns.some((p) => matchesCallee(path, p));
}

/** `require(...)`: its arguments are import specifiers and its statement is never deleted. */
export function isRequireCall(callee: Node): boolean {
  return callee.type === "Identifier" && callee.name === "require";
}

/**
 * A literal constant (02 §2.4.1): a literal, unary `+`/`-` of a numeric literal, a template
 * without expressions, an array or object of literal constants, or binary arithmetic of them.
 */
export function isLiteralConstant(node: Node | null | undefined): boolean {
  if (node === null || node === undefined) {
    return false;
  }
  switch (node.type) {
    case "NumericLiteral":
    case "StringLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
    case "RegExpLiteral":
      return true;
    case "TemplateLiteral":
      return node.expressions.length === 0;
    case "UnaryExpression":
      return (
        (node.operator === "-" || node.operator === "+") &&
        (node.argument.type === "NumericLiteral" || node.argument.type === "BigIntLiteral")
      );
    case "ArrayExpression":
      return node.elements.every((e) => e !== null && isLiteralConstant(e));
    case "ObjectExpression":
      return node.properties.every(
        (p) => p.type === "ObjectProperty" && !p.computed && isLiteralConstant(p.value as Node),
      );
    case "BinaryExpression":
      return (
        ["+", "-", "*", "/", "%", "**"].includes(node.operator) &&
        isLiteralConstant(node.left) &&
        isLiteralConstant(node.right)
      );
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return isLiteralConstant(node.expression);
    default:
      return false;
  }
}

/** TS nodes that carry runtime code; every other `TS*` node is type-only and skipped. */
export const RUNTIME_TS_NODES: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
  "TSInstantiationExpression",
  "TSParameterProperty",
  "TSModuleDeclaration",
  "TSModuleBlock",
  "TSExportAssignment",
  // An enum is an object at run time, and a `const enum`'s values are inlined where it is used.
  "TSEnumDeclaration",
  "TSEnumBody",
  "TSEnumMember",
  "TSImportEqualsDeclaration",
]);

/** Node keys that hold type-only syntax on otherwise runtime nodes. */
export const TYPE_KEYS: ReadonlySet<string> = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeParameters",
  "superTypeArguments",
  "implements",
  "predicate",
]);

const isTypeKind = (kind: unknown): boolean => kind === "type" || kind === "typeof";
const kindOf = (node: Node): unknown =>
  "importKind" in node ? node.importKind : "exportKind" in node ? node.exportKind : null;

/** `import type`, `export type` and a list of only `type` names: they load nothing (PE-28). */
function isTypeOnlyModuleStatement(node: Node): boolean {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
      return (
        isTypeKind(kindOf(node)) ||
        (node.specifiers.length > 0 && node.specifiers.every((s) => isTypeKind(kindOf(s))))
      );
    case "ExportAllDeclaration":
    case "TSImportEqualsDeclaration":
      return isTypeKind(kindOf(node));
    default:
      return false;
  }
}

/** A namespace that holds only types compiles to nothing. */
function isTypeOnlyNamespace(node: Node): boolean {
  if (node.type !== "TSModuleDeclaration") {
    return false;
  }
  const body = node.body as Node;
  return body.type === "TSModuleBlock" ? body.body.every((s) => isTypeOnly(s)) : isTypeOnly(body);
}

/** True when the whole node is type-only or `declare`d (no runtime code inside). */
export function isTypeOnly(node: Node): boolean {
  if (isTypeOnlyModuleStatement(node) || isTypeOnlyNamespace(node)) {
    return true;
  }
  if (node.type.startsWith("TS") && !RUNTIME_TS_NODES.has(node.type)) {
    return true;
  }
  if (node.type === "TSModuleDeclaration" && node.declare === true) {
    return true;
  }
  return "declare" in node && node.declare === true;
}
