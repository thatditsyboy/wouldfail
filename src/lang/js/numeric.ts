/**
 * Kind inference without a type checker: R3b numeric evidence for TS arithmetic, the `return`
 * replacement table (02 §2.4.1) and the `constant` increment (PLAN §3.6.3).
 */
import type { Node } from "@babel/types";
import { isFunctionNode } from "./names.ts";

const isNumberType = (t: Node | null | undefined) => t?.type === "TSNumberKeyword";

/** `number[]`, `readonly number[]` or `Array<number>` / `ReadonlyArray<number>`. */
function isNumberArrayType(t: Node | null | undefined): boolean {
  if (t?.type === "TSArrayType") {
    return isNumberType(t.elementType);
  }
  if (t?.type === "TSTypeOperator") {
    return isNumberArrayType(t.typeAnnotation);
  }
  if (t?.type === "TSTypeReference" && t.typeName.type === "Identifier") {
    const params = (t as { typeParameters?: { params: Node[] } | null }).typeParameters?.params;
    return (
      ["Array", "ReadonlyArray"].includes(t.typeName.name) &&
      params?.length === 1 &&
      isNumberType(params[0])
    );
  }
  return false;
}

function annotationOf(id: Node | null | undefined): Node | null {
  return id?.type === "Identifier" && id.typeAnnotation?.type === "TSTypeAnnotation"
    ? id.typeAnnotation.typeAnnotation
    : null;
}

interface NumberScope {
  readonly numbers: Set<string>;
  readonly arrays: Set<string>;
}

function noteParam(param: Node, scope: NumberScope): void {
  const id = param.type === "AssignmentPattern" ? param.left : param;
  const type = annotationOf(id);
  if (id.type === "Identifier" && isNumberType(type)) {
    scope.numbers.add(id.name);
  } else if (id.type === "Identifier" && isNumberArrayType(type)) {
    scope.arrays.add(id.name);
  }
}

/**
 * R3b as extended by P2-W5 (M1): a declarator is numeric when annotated `number`, or when it has
 * no annotation and a numeric-evident initializer (`let sum = 0`, `const n = xs.length`), which
 * TypeScript infers as `number`; a `for (const x of xs)` binding is numeric when `xs` is
 * annotated `number[]`.
 */
function noteDeclarator(node: Node, scope: NumberScope): void {
  if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") {
    return;
  }
  const type = annotationOf(node.id);
  if (
    isNumberType(type) ||
    (type === null && node.init && isNumericEvident(node.init, scope.numbers))
  ) {
    scope.numbers.add(node.id.name);
  } else if (isNumberArrayType(type)) {
    scope.arrays.add(node.id.name);
  }
}

function noteForOf(node: Node, scope: NumberScope): void {
  if (node.type !== "ForOfStatement" || node.left.type !== "VariableDeclaration") {
    return;
  }
  const id = node.left.declarations[0]?.id;
  if (
    id?.type === "Identifier" &&
    node.right.type === "Identifier" &&
    scope.arrays.has(node.right.name)
  ) {
    scope.numbers.add(id.name);
  }
}

/** Numeric identifiers of one function (params and declarations, in source order). */
export function numberIdentifiers(fn: Node): ReadonlySet<string> {
  const scope: NumberScope = { numbers: new Set(), arrays: new Set() };
  if ("params" in fn) {
    for (const param of fn.params) {
      noteParam(param.type === "TSParameterProperty" ? param.parameter : (param as Node), scope);
    }
  }
  const visit = (node: Node, top: boolean): void => {
    if (!top && isFunctionNode(node)) {
      return;
    }
    noteForOf(node, scope);
    noteDeclarator(node, scope);
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "extra" || key === "params") {
        continue;
      }
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child !== null && typeof child === "object" && typeof child.type === "string") {
          visit(child as Node, false);
        }
      }
    }
  };
  visit(fn, true);
  return scope.numbers;
}

const ARITHMETIC_EVIDENT = new Set(["-", "*", "/", "%", "**"]);

/**
 * R3b: an operand is numeric-evident when it is a numeric literal, an arithmetic subexpression,
 * `.length`, `Math.*`, unary `+`, or an identifier annotated `number` in the same function.
 */
export function isNumericEvident(node: Node, numbers: ReadonlySet<string>): boolean {
  switch (node.type) {
    case "NumericLiteral":
      return true;
    case "UnaryExpression":
      return (
        node.operator === "+" || (node.operator === "-" && node.argument.type === "NumericLiteral")
      );
    case "BinaryExpression":
      return (
        ARITHMETIC_EVIDENT.has(node.operator) ||
        (node.operator === "+" &&
          (isNumericEvident(node.left as Node, numbers) || isNumericEvident(node.right, numbers)))
      );
    case "MemberExpression":
    case "OptionalMemberExpression":
      return (
        (!node.computed &&
          node.property.type === "Identifier" &&
          node.property.name === "length") ||
        (node.object.type === "Identifier" && node.object.name === "Math")
      );
    case "CallExpression":
      return (
        node.callee.type === "MemberExpression" &&
        node.callee.object.type === "Identifier" &&
        node.callee.object.name === "Math"
      );
    case "Identifier":
      return numbers.has(node.name);
    case "TSNonNullExpression":
      return isNumericEvident(node.expression, numbers);
    case "TSAsExpression":
      return node.typeAnnotation.type === "TSNumberKeyword";
    default:
      return false;
  }
}

export function isStringish(node: Node): boolean {
  return node.type === "StringLiteral" || node.type === "TemplateLiteral";
}

const ARRAY_METHODS = new Set(["map", "filter", "slice", "concat", "flat", "flatMap"]);

function returnsArray(node: Node): boolean {
  if (node.type === "ArrayExpression") {
    return true;
  }
  if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
    return false;
  }
  const callee = node.callee;
  if (
    (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") ||
    callee.computed ||
    callee.property.type !== "Identifier"
  ) {
    return false;
  }
  const name = callee.property.name;
  const owner = callee.object.type === "Identifier" ? callee.object.name : null;
  return (
    ARRAY_METHODS.has(name) ||
    (owner === "Array" && name === "from") ||
    (owner === "Object" && ["keys", "values", "entries"].includes(name))
  );
}

function containsNull(type: Node | null | undefined): boolean {
  if (type === null || type === undefined) {
    return false;
  }
  if (type.type === "TSNullKeyword") {
    return true;
  }
  return Object.values(type).some((value) =>
    (Array.isArray(value) ? value : [value]).some(
      (child) =>
        child !== null &&
        typeof child === "object" &&
        typeof child.type === "string" &&
        containsNull(child as Node),
    ),
  );
}

export interface ReturnContext {
  readonly ts: boolean;
  readonly numbers: ReadonlySet<string>;
  /** The function's declared return type annotation, if any. */
  readonly returnType: Node | null;
}

/** `return` replacement by kind (02 §2.4.1 table, R3b); null when no mutant is generated. */
export function returnReplacement(arg: Node, ctx: ReturnContext): string | null {
  if (
    arg.type === "NullLiteral" ||
    arg.type === "BooleanLiteral" ||
    (arg.type === "Identifier" && arg.name === "undefined") ||
    (arg.type === "UnaryExpression" && arg.operator === "void")
  ) {
    return null;
  }
  const numericLiteral =
    arg.type === "NumericLiteral"
      ? arg.value
      : arg.type === "UnaryExpression" &&
          (arg.operator === "-" || arg.operator === "+") &&
          arg.argument.type === "NumericLiteral"
        ? arg.argument.value
        : null;
  if (numericLiteral !== null) {
    return numericLiteral === 0 ? "1" : "0";
  }
  if (arg.type === "BinaryExpression" && arg.left.type !== "PrivateName") {
    if (arg.operator === "+" && (isStringish(arg.left) || isStringish(arg.right))) {
      return '""';
    }
    const numericPlus =
      !ctx.ts ||
      isNumericEvident(arg.left, ctx.numbers) ||
      isNumericEvident(arg.right, ctx.numbers);
    if (ARITHMETIC_EVIDENT.has(arg.operator) || (arg.operator === "+" && numericPlus)) {
      return "0";
    }
  }
  if (arg.type === "StringLiteral") {
    return arg.value === "" ? '"wouldfail"' : '""';
  }
  if (arg.type === "TemplateLiteral") {
    const empty = arg.expressions.length === 0 && arg.quasis.every((q) => q.value.raw === "");
    return empty ? '"wouldfail"' : '""';
  }
  if (returnsArray(arg)) {
    return "[]";
  }
  if (containsNull(ctx.returnType)) {
    return "null";
  }
  return ctx.ts ? "undefined!" : "undefined";
}

/**
 * `constant`: an integer literal's raw text → the text of `n + 1`, keeping the radix of a
 * `0x`/`0o`/`0b` literal. Null for floats, exponents and anything that does not parse.
 */
export function incrementInteger(raw: string): string | null {
  const clean = raw.replaceAll("_", "");
  const prefixed = /^0([xob])([0-9a-f]+)$/i.exec(clean);
  if (prefixed !== null) {
    const kind = (prefixed[1] ?? "x").toLowerCase();
    const radix = kind === "x" ? 16 : kind === "o" ? 8 : 2;
    const value = parseBigInt(prefixed[2] ?? "", radix);
    return value === null ? null : `0${prefixed[1]}${(value + 1n).toString(radix)}`;
  }
  if (!/^\d+$/.test(clean)) {
    return null;
  }
  // Legacy octal (`017`, sloppy mode only) keeps its value; the replacement is plain decimal.
  const legacyOctal = /^0[0-7]+$/.test(clean);
  const value = parseBigInt(legacyOctal ? clean.slice(1) : clean, legacyOctal ? 8 : 10);
  return value === null ? null : (value + 1n).toString(10);
}

function parseBigInt(digits: string, radix: number): bigint | null {
  let value = 0n;
  for (const char of digits.toLowerCase()) {
    const digit = Number.parseInt(char, radix);
    if (Number.isNaN(digit)) {
      return null;
    }
    value = value * BigInt(radix) + BigInt(digit);
  }
  return value;
}
