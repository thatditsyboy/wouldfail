// What one source file imports and how it reaches `process`, for scripts/check-boundaries.mjs.
// Parsed with Babel (the parser we bundle). Besides import syntax, these count as imports:
// `require("x")`, `process.getBuiltinModule("x")` (also through `globalThis.process` or a
// computed key) and `createRequire(...)("x")`. A loader called with a non-literal name, a
// non-literal `import()`, or a loader or `createRequire` used other than by a direct call is a
// violation, because the check could no longer see what is loaded. `process["exit"]`,
// `const { exit } = process` and `globalThis.process.exit` count as exits. Known limit: aliasing
// `process` itself (`const p = process; p.exit()`) is only seen as a process reference.
import { parse } from "@babel/parser";

/**
 * @typedef {import("@babel/types").Node} Node
 * @typedef {{ source: string, line: number, typeOnly?: boolean }} ImportRef
 * @typedef {{ line: number, message: string }} Violation
 * @typedef {{ imports: ImportRef[], exits: number[], processRefs: number[], violations: Violation[] }} FileFacts
 * @typedef {{ facts: FileFacts, handled: Set<Node>, notRefs: Set<Node>, memberObjects: Set<Node> }} WalkState
 */

/** Globals through which `process` can be reached without naming it. */
const GLOBAL_OBJECTS = ["globalThis", "global"];
/** Calls that load a module by name, like an import. */
const LOADER_CALLS = ["require", "getBuiltinModule"];

/**
 * Imports (including require, createRequire and getBuiltinModule calls), process.exit calls,
 * `process` references and constructs that hide either from this check, in one file.
 * @param {string} code
 * @param {string} filename
 * @returns {FileFacts}
 */
export function collectFacts(code, filename) {
  const ast = parse(code, {
    sourceType: "module",
    sourceFilename: filename,
    plugins: ["typescript"],
  });
  /** @type {WalkState} */
  const state = {
    facts: { imports: [], exits: [], processRefs: [], violations: [] },
    handled: new Set(),
    notRefs: new Set(),
    memberObjects: new Set(),
  };
  walk(ast.program, (node) => visit(node, state));
  return state.facts;
}

/**
 * The string a module specifier argument holds, or undefined when it is not a literal. A
 * template literal without expressions counts as a literal.
 * @param {Node | undefined} node
 */
export function literalText(node) {
  if (node?.type === "StringLiteral") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/**
 * Property name of a member expression, computed or not, when it is statically known.
 * @param {Node} node
 */
function propertyName(node) {
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") {
    return undefined;
  }
  if (!node.computed) {
    return node.property.type === "Identifier" ? node.property.name : undefined;
  }
  return literalText(node.property);
}

/**
 * True for `process`, `globalThis.process` and `globalThis["process"]`.
 * @param {Node} node
 */
export function isProcessRef(node) {
  if (node.type === "Identifier") {
    return node.name === "process";
  }
  const object = /** @type {{ object?: Node }} */ (node).object;
  return (
    propertyName(node) === "process" &&
    object?.type === "Identifier" &&
    GLOBAL_OBJECTS.includes(object.name)
  );
}

/**
 * @param {Node} node
 * @param {WalkState} state
 */
function visit(node, state) {
  const { facts } = state;
  const line = node.loc?.start.line ?? 0;
  switch (node.type) {
    case "ImportDeclaration":
      facts.imports.push({ source: node.source.value, line, typeOnly: node.importKind === "type" });
      return;
    case "ExportAllDeclaration":
    case "ExportNamedDeclaration":
      if (node.source) {
        facts.imports.push({
          source: node.source.value,
          line,
          typeOnly: node.exportKind === "type",
        });
      }
      return;
    case "ImportExpression":
      visitDynamicImport(literalText(node.source), line, facts);
      return;
    case "TSImportEqualsDeclaration":
      if (node.moduleReference.type === "TSExternalModuleReference") {
        facts.imports.push({ source: node.moduleReference.expression.value, line });
      }
      return;
    case "CallExpression":
    case "OptionalCallExpression":
      visitCall(node, line, state);
      return;
    default:
      visitReference(node, line, state);
  }
}

/**
 * @param {string | undefined} source
 * @param {number} line
 * @param {FileFacts} facts
 */
function visitDynamicImport(source, line, facts) {
  if (source === undefined) {
    facts.violations.push({ line, message: "dynamic import() needs a literal specifier" });
  } else {
    facts.imports.push({ source, line });
  }
}

/**
 * require("x"), process.getBuiltinModule("x") and createRequire(...)("x") load x like an import.
 * @param {import("@babel/types").CallExpression | import("@babel/types").OptionalCallExpression} node
 * @param {number} line
 * @param {WalkState} state
 */
function visitCall(node, line, state) {
  const callee = node.callee;
  const name =
    callee.type === "Identifier" ? callee.name : propertyName(/** @type {Node} */ (callee));
  const viaCreateRequire = callee.type === "CallExpression" && isCreateRequire(callee.callee);
  if (viaCreateRequire) {
    state.handled.add(callee.callee);
  } else if (name === undefined || !LOADER_CALLS.includes(name)) {
    return;
  }
  state.handled.add(callee);
  const what = viaCreateRequire ? "createRequire(...)()" : `${name}()`;
  const source = literalText(/** @type {Node | undefined} */ (node.arguments[0]));
  if (source === undefined) {
    state.facts.violations.push({ line, message: `${what} needs a literal module name` });
    return;
  }
  const builtin = name === "getBuiltinModule" && !source.startsWith("node:");
  state.facts.imports.push({ source: builtin ? `node:${source}` : source, line });
}

/**
 * @param {Node} node
 */
function isCreateRequire(node) {
  return (
    (node.type === "Identifier" && node.name === "createRequire") ||
    propertyName(node) === "createRequire"
  );
}

/**
 * Member accesses, destructuring and bare identifiers that reach `process`, `exit` or a loader.
 * @param {Node} node
 * @param {number} line
 * @param {WalkState} state
 */
function visitReference(node, line, state) {
  const { facts } = state;
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    if (!node.computed) {
      state.notRefs.add(node.property);
    }
    visitMember(node, line, state);
  } else if (node.type === "ObjectProperty" && !node.computed) {
    state.notRefs.add(node.key);
  } else if (node.type === "ImportSpecifier") {
    state.notRefs.add(node.imported);
    state.notRefs.add(node.local);
  } else if (node.type === "VariableDeclarator" && node.init) {
    if (node.id.type === "ObjectPattern") {
      state.memberObjects.add(node.init);
    }
    visitDestructure(node.id, node.init, line, facts);
  } else if (node.type === "AssignmentExpression") {
    visitDestructure(node.left, node.right, line, facts);
  } else if (node.type === "Identifier" && !state.notRefs.has(node) && !state.handled.has(node)) {
    if (node.name === "process") {
      facts.processRefs.push(line);
      if (!state.memberObjects.has(node)) {
        // Review m7: `const p = process`, `Reflect.get(process, ...)`, `f(process)` hide members.
        facts.violations.push({ line, message: "process may only be used as process.<name>" });
      }
    } else if (node.name === "Function" || node.name === "eval") {
      facts.violations.push({
        line,
        message: `${node.name} (code from strings) is not allowed in src/`,
      });
    } else if (node.name === "require" || node.name === "createRequire") {
      facts.violations.push({ line, message: `${node.name} may only be called directly` });
    }
  }
}

/**
 * @param {import("@babel/types").MemberExpression | import("@babel/types").OptionalMemberExpression} node
 * @param {number} line
 * @param {WalkState} state
 */
function visitMember(node, line, state) {
  const { facts } = state;
  if (isProcessRef(node)) {
    // globalThis.process: count it once here and not again for the `globalThis` identifier.
    facts.processRefs.push(line);
    state.notRefs.add(node.object);
    if (!state.memberObjects.has(node)) {
      facts.violations.push({ line, message: "process may only be used as process.<name>" });
    }
    return;
  }
  if (isProcessRef(node.object)) {
    state.memberObjects.add(node.object);
  }
  const reached = propertyName(node);
  if (
    node.object.type === "Identifier" &&
    GLOBAL_OBJECTS.includes(node.object.name) &&
    (reached === "Function" || reached === "eval")
  ) {
    facts.violations.push({
      line,
      message: `${reached} (code from strings) is not allowed in src/`,
    });
  }
  if (!isProcessRef(node.object)) {
    if (isCreateRequire(node) && !state.handled.has(node)) {
      facts.violations.push({ line, message: "createRequire may only be called directly" });
    }
    return;
  }
  const name = propertyName(node);
  if (name === "exit") {
    facts.exits.push(line);
  } else if (name === "getBuiltinModule" && !state.handled.has(node)) {
    facts.violations.push({ line, message: "getBuiltinModule may only be called directly" });
  } else if (name === undefined) {
    facts.violations.push({ line, message: "computed process member needs a literal key" });
  }
}

/**
 * `const { exit } = process` counts as exit; destructuring a loader out of process is a violation.
 * @param {Node} target
 * @param {Node} value
 * @param {number} line
 * @param {FileFacts} facts
 */
function visitDestructure(target, value, line, facts) {
  if (target.type !== "ObjectPattern" || !isProcessRef(value)) {
    return;
  }
  for (const prop of target.properties) {
    const name = prop.type === "ObjectProperty" ? keyName(prop) : undefined;
    if (name === "exit") {
      facts.exits.push(line);
    } else if (name === undefined || name === "getBuiltinModule") {
      const what = name ?? "a computed key or rest element";
      facts.violations.push({ line, message: `destructuring ${what} from process` });
    }
  }
}

/**
 * @param {import("@babel/types").ObjectProperty} prop
 */
function keyName(prop) {
  if (!prop.computed && prop.key.type === "Identifier") {
    return prop.key.name;
  }
  return literalText(prop.key);
}

/**
 * Depth-first walk over every object that carries a string `type` tag.
 * @param {unknown} node
 * @param {(node: import("@babel/types").Node) => void} fn
 */
export function walk(node, fn) {
  if (Array.isArray(node)) {
    for (const child of node) {
      walk(child, fn);
    }
    return;
  }
  if (node === null || typeof node !== "object") {
    return;
  }
  const record = /** @type {Record<string, unknown>} */ (node);
  if (typeof record["type"] === "string") {
    fn(/** @type {import("@babel/types").Node} */ (node));
  }
  for (const [key, value] of Object.entries(record)) {
    if (key !== "loc" && key !== "extra" && typeof value === "object") {
      walk(value, fn);
    }
  }
}
