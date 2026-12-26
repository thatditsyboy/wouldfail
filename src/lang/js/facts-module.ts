/**
 * Module-level facts for JS/TS: imports (ESM, `require`, `?raw`), definitions, and mocks
 * (`vi.mock`, `jest.mock`, `vi.spyOn`). Used by facts.ts.
 */
import type { CallExpression, File, Node } from "@babel/types";
import type { DefinitionFact, ImportFact, MockFact, ReadFact } from "../../core/test-facts.ts";
import { eachChild, memberPath, propertyName, stringValue, unwrap } from "./ast-util.ts";

const MODULE_MOCKS = new Set([
  "vi.mock",
  "vi.doMock",
  "jest.mock",
  "jest.doMock",
  "jest.unstable_mockModule",
  "jest.setMock",
]);
const ORIGINAL = /^(importOriginal|importActual|requireActual|importMock)$/;

export interface ImportResult {
  readonly fact: ImportFact;
  /** A Vite `?raw` import or an `import.meta.glob(..., { query: "?raw" })`: a T11 read. */
  readonly raw: Omit<ReadFact, "text"> | null;
}

function rawRead(line: number, specifier: string): Omit<ReadFact, "text"> | null {
  const query = specifier.indexOf("?");
  if (query < 0 || !/[?&](raw|inline)\b/.test(specifier.slice(query))) {
    return null;
  }
  return {
    line,
    kind: "raw-import",
    path: specifier.slice(0, query),
    pathBase: "file",
    target: null,
    argIndex: null,
  };
}

function requireSource(init: Node | null | undefined): string | null {
  let n = init ? unwrap(init) : null;
  if (n?.type === "AwaitExpression") {
    n = unwrap(n.argument);
  }
  if (n?.type === "CallExpression" && memberPath(n.callee) === "require") {
    return stringValue(n.arguments[0] as Node | undefined);
  }
  if (n?.type === "ImportExpression") {
    return stringValue(n.source);
  }
  return null;
}

function patternNames(id: Node): Array<{ imported: string; local: string }> {
  if (id.type === "Identifier") {
    return [{ imported: "*", local: id.name }];
  }
  if (id.type !== "ObjectPattern") {
    return [];
  }
  const out: Array<{ imported: string; local: string }> = [];
  for (const prop of id.properties) {
    if (prop.type === "ObjectProperty" && prop.key.type === "Identifier") {
      const local = prop.value.type === "Identifier" ? prop.value.name : prop.key.name;
      out.push({ imported: prop.key.name, local });
    }
  }
  return out;
}

function globRaw(node: Node, line: number): Omit<ReadFact, "text"> | null {
  if (node.type !== "CallExpression" || memberPath(node.callee) !== "import.meta.glob") {
    return null;
  }
  const options = node.arguments[1] === undefined ? null : unwrap(node.arguments[1] as Node);
  const raw =
    options?.type === "ObjectExpression" &&
    options.properties.some((p) => {
      if (p.type !== "ObjectProperty") {
        return false;
      }
      const value = stringValue(p.value as Node);
      return value === "?raw" || value === "raw";
    });
  const pattern = stringValue(node.arguments[0] as Node | undefined);
  return raw && pattern !== null
    ? { line, kind: "raw-import", path: pattern, pathBase: "file", target: null, argIndex: null }
    : null;
}

/** The import this node makes, if any. */
export function importOf(node: Node, lineAt: (n: Node) => number): ImportResult | null {
  const line = lineAt(node);
  if (node.type === "ImportDeclaration") {
    const names = node.specifiers.map((s) => ({
      imported:
        s.type === "ImportSpecifier"
          ? s.imported.type === "Identifier"
            ? s.imported.name
            : s.imported.value
          : s.type === "ImportDefaultSpecifier"
            ? "default"
            : "*",
      local: s.local.name,
    }));
    const source = node.source.value;
    return {
      fact: { line, source: source.split("?")[0] ?? source, names },
      raw: rawRead(line, source),
    };
  }
  if (node.type === "VariableDeclarator") {
    const source = requireSource(node.init);
    return source === null
      ? null
      : { fact: { line, source, names: patternNames(node.id) }, raw: rawRead(line, source) };
  }
  const glob = globRaw(node, line);
  return glob === null ? null : { fact: { line, source: glob.path ?? "", names: [] }, raw: glob };
}

function returnedObject(fn: Node): Node | null {
  const body = unwrap((fn as { body?: Node }).body ?? fn);
  if (body.type === "ObjectExpression") {
    return body;
  }
  if (body.type === "BlockStatement") {
    const ret = body.body.find((s) => s.type === "ReturnStatement");
    return ret?.type === "ReturnStatement" && ret.argument ? unwrap(ret.argument) : null;
  }
  return null;
}

function usesOriginal(fn: Node): boolean {
  let found = false;
  const visit = (n: Node): void => {
    if (n.type === "CallExpression") {
      const path = memberPath(n.callee) ?? "";
      if (ORIGINAL.test(path.split(".").pop() ?? "")) {
        found = true;
      }
    }
    eachChild(n, visit);
  };
  visit(fn);
  return found;
}

function objectKeys(node: Node | null): string[] {
  if (node?.type !== "ObjectExpression") {
    return [];
  }
  return node.properties
    .map((p) =>
      p.type === "ObjectProperty" || p.type === "ObjectMethod"
        ? p.key.type === "Identifier"
          ? p.key.name
          : stringValue(p.key)
        : null,
    )
    .filter((k): k is string => k !== null)
    .sort();
}

/** A module mock or a spy this call makes, without its line. */
export function mockOf(
  call: CallExpression,
  parents: readonly Node[],
  text: (n: Node) => string,
): Omit<MockFact, "line"> | null {
  const path = memberPath(call.callee);
  const args = call.arguments as Node[];
  if (path !== null && MODULE_MOCKS.has(path)) {
    const first = args[0] === undefined ? null : unwrap(args[0]);
    const target =
      first?.type === "ImportExpression" ? stringValue(first.source) : stringValue(first);
    if (target === null) {
      return null;
    }
    const factory = args[1] === undefined ? null : unwrap(args[1]);
    const isFactory =
      factory?.type === "ArrowFunctionExpression" || factory?.type === "FunctionExpression";
    const partial = isFactory && usesOriginal(factory);
    const keys = isFactory ? objectKeys(returnedObject(factory)) : [];
    return { kind: "module", target, full: !partial, keys, passThrough: false, text: text(call) };
  }
  if (path === "vi.spyOn" || path === "jest.spyOn") {
    const parent = parents[parents.length - 1];
    const implemented =
      parent?.type === "MemberExpression" && (propertyName(parent) ?? "").startsWith("mock");
    const key = stringValue(args[1]);
    const target = args[0] === undefined ? "" : text(args[0]);
    return {
      kind: "spy",
      target,
      full: false,
      keys: key === null ? [] : [key],
      passThrough: !implemented,
      text: text(call),
    };
  }
  return null;
}

function classDefinitions(
  node: Node,
  lineAt: (n: Node) => number,
  endAt: (n: Node) => number,
): DefinitionFact[] {
  if (node.type !== "ClassDeclaration" && node.type !== "ClassExpression") {
    return [];
  }
  const out: DefinitionFact[] = [];
  for (const member of node.body.body) {
    if (
      (member.type === "ClassMethod" || member.type === "ClassProperty") &&
      member.key.type === "Identifier"
    ) {
      out.push({
        name: member.key.name,
        kind: "method",
        line: lineAt(member),
        endLine: endAt(member),
      });
    }
  }
  return out;
}

function declaratorKind(init: Node | null | undefined): DefinitionFact["kind"] {
  const n = init ? unwrap(init) : null;
  if (n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression") {
    return "function";
  }
  return n?.type === "ClassExpression" ? "class" : "value";
}

function statementDefinitions(
  stmt: Node,
  lineAt: (n: Node) => number,
  endAt: (n: Node) => number,
): DefinitionFact[] {
  const def = (name: string, kind: DefinitionFact["kind"], n: Node): DefinitionFact => ({
    name,
    kind,
    line: lineAt(n),
    endLine: endAt(n),
  });
  if (stmt.type === "FunctionDeclaration" && stmt.id) {
    return [def(stmt.id.name, "function", stmt)];
  }
  if (stmt.type === "ClassDeclaration" && stmt.id) {
    return [def(stmt.id.name, "class", stmt), ...classDefinitions(stmt, lineAt, endAt)];
  }
  if (stmt.type === "VariableDeclaration") {
    return stmt.declarations.flatMap((d) =>
      d.id.type === "Identifier"
        ? [
            def(d.id.name, declaratorKind(d.init), d),
            ...(d.init ? classDefinitions(unwrap(d.init), lineAt, endAt) : []),
          ]
        : [],
    );
  }
  if (stmt.type === "ExpressionStatement" && stmt.expression.type === "AssignmentExpression") {
    // exports.f = function () {} / module.exports.f = () => {}
    const name = propertyName(stmt.expression.left as Node);
    const owner =
      stmt.expression.left.type === "MemberExpression"
        ? memberPath(stmt.expression.left.object)
        : null;
    if (name !== null && (owner === "exports" || owner === "module.exports")) {
      return [def(name, declaratorKind(stmt.expression.right), stmt)];
    }
  }
  return [];
}

/** Top-level functions, classes (and their methods) and values. */
export function definitionsOf(
  ast: File,
  lineAt: (n: Node) => number,
  endAt: (n: Node) => number,
): DefinitionFact[] {
  const out: DefinitionFact[] = [];
  for (const raw of ast.program.body) {
    const stmt =
      (raw.type === "ExportNamedDeclaration" || raw.type === "ExportDefaultDeclaration") &&
      raw.declaration
        ? raw.declaration
        : raw;
    out.push(...statementDefinitions(stmt as Node, lineAt, endAt));
  }
  return out;
}
