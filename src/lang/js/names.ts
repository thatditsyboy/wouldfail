/**
 * The `function` field (02 §2.4.4, 03 §2.3a): the enclosing scope path, `Class.method`,
 * `outer.inner`, `<anonymous>` for unnamed functions, `<module>` at top level.
 */
import type { Node } from "@babel/types";

export const MODULE_SCOPE = "<module>";
export const ANONYMOUS = "<anonymous>";

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

export function isFunctionNode(node: Node): boolean {
  return FUNCTION_TYPES.has(node.type);
}

export function isClassNode(node: Node): boolean {
  return node.type === "ClassDeclaration" || node.type === "ClassExpression";
}

/** Name of a property key: identifier, string, number, private name; `<computed>` otherwise. */
function keyName(key: Node, computed: boolean): string {
  if (!computed && key.type === "Identifier") {
    return key.name;
  }
  if (key.type === "StringLiteral") {
    return key.value;
  }
  if (key.type === "NumericLiteral") {
    return String(key.value);
  }
  if (key.type === "PrivateName") {
    return `#${key.id.name}`;
  }
  return "<computed>";
}

/** Last segment of an assignment target: `module.exports.run = ...` → `run`. */
function targetName(node: Node): string | null {
  if (node.type === "Identifier") {
    return node.name;
  }
  if (
    (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
    !node.computed &&
    node.property.type === "Identifier"
  ) {
    return node.property.name;
  }
  return null;
}

/** The name a function or class gets from where it is defined. */
function nameFromParent(parent: Node | undefined): string | null {
  if (parent === undefined) {
    return null;
  }
  switch (parent.type) {
    case "VariableDeclarator":
      return targetName(parent.id);
    case "AssignmentExpression":
      return targetName(parent.left);
    case "ObjectProperty":
    case "ClassProperty":
    case "ClassAccessorProperty":
      return keyName(parent.key, parent.computed);
    case "ClassPrivateProperty":
      return keyName(parent.key, false);
    default:
      return null;
  }
}

/** Display name of a function or class node, given its parent. */
export function scopeName(node: Node, parent: Node | undefined): string {
  if (node.type === "ObjectMethod" || node.type === "ClassMethod") {
    return keyName(node.key, node.computed);
  }
  if (node.type === "ClassPrivateMethod") {
    return keyName(node.key, false);
  }
  if (
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ClassDeclaration" ||
      node.type === "ClassExpression") &&
    node.id !== null &&
    node.id !== undefined
  ) {
    return node.id.name;
  }
  return nameFromParent(parent) ?? ANONYMOUS;
}

export function joinScope(outer: string, name: string): string {
  return outer === MODULE_SCOPE ? name : `${outer}.${name}`;
}
