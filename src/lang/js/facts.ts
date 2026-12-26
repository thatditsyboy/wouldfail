/**
 * JS/TS facts for the tamper engine (02 §2.10, 03 §3.1): test and suite entities with their
 * assertions, markers, mocks and body tokens; same-file helpers; comments (T09); imports;
 * definitions; source-text reads and stringified functions (T11); mutation-run probes (T12).
 * Parsed with the bundled Babel (parse.ts); nothing is executed.
 */
import type { CallExpression, File, Node } from "@babel/types";
import { lineIndex, lineOf } from "../../core/lines.ts";
import type { CommentFact, DefinitionFact, FactsResult } from "../../core/test-facts.ts";
import { recognizeAssertion } from "./assertions.ts";
import {
  type CommentRanges,
  calleeName,
  capText,
  eachChild,
  stringValue,
  unwrap,
} from "./ast-util.ts";
import {
  bodyTokens,
  chainMarkers,
  lineAt,
  paramNames,
  runtimeSkip,
  shapeOf,
  skipHandles,
  textOf,
  titleOf,
} from "./facts-entity.ts";
import { definitionsOf, importOf, mockOf } from "./facts-module.ts";
import { readsOfCall, visitOther } from "./facts-reads.ts";
import type { Frame, HelperBuilder, State, TestBuilder } from "./facts-state.ts";
import { parseJs } from "./parse.ts";
import { type TestCallShape, testCallShape } from "./test-calls.ts";

const MAX_FACT_BYTES = 4 * 1024 * 1024;

function visitTestCall(
  state: State,
  call: CallExpression,
  shape: TestCallShape,
  frame: Frame,
): void {
  const title = titleOf(state, shape.title);
  const flags = {
    dynamicTitle: frame.dynamicTitle === true || stringValue(shape.title) === null,
    tableTitle: frame.tableTitle === true || shape.rows !== null,
  };
  if (shape.kind === "suite") {
    const suites = [...frame.suites, title];
    if (shape.fn !== null) {
      visitFunctionBody(state, shape.fn, { ...frame, suites, ...flags });
    }
    pushEntity(state, call, shape, suites, null, flags);
    return;
  }
  const builder: TestBuilder = {
    assertions: [],
    calls: new Set(),
    markers: [],
    mocks: [],
    inlineSnapshots: [],
    localCalls: new Map(),
    skipHandles: skipHandles(shape.fn),
  };
  if (shape.fn !== null) {
    visitFunctionBody(state, shape.fn, { ...frame, test: builder, helper: null });
  }
  pushEntity(state, call, shape, [...frame.suites, title], builder, flags);
}

function pushEntity(
  state: State,
  call: CallExpression,
  shape: TestCallShape,
  chain: readonly string[],
  builder: TestBuilder | null,
  flags: { readonly dynamicTitle: boolean; readonly tableTitle: boolean },
): void {
  const tokens = bodyTokens(state, shape.fn);
  state.tests.push({
    id: chain.join(" > "),
    kind: shape.kind,
    title: chain[chain.length - 1] ?? "",
    line: lineAt(state, call),
    endLine: lineOf(state.index, Math.max(call.start ?? 0, (call.end ?? 1) - 1)),
    rows: shape.rows,
    tokens,
    shape: shapeOf(tokens, shape.rows === null ? [] : paramNames(shape.fn)),
    assertions: builder?.assertions ?? [],
    calls: [...(builder?.calls ?? [])].sort(),
    markers: [...chainMarkers(state, call, shape), ...(builder?.markers ?? [])],
    mocks: builder?.mocks ?? [],
    inlineSnapshots: builder?.inlineSnapshots ?? [],
    ...(flags.dynamicTitle ? { dynamicTitle: true } : {}),
    ...(flags.tableTitle ? { tableTitle: true } : {}),
  });
}

function visitFunctionBody(state: State, fn: Node, frame: Frame): void {
  const inner = { ...frame, params: paramNames(fn) };
  const body = (fn as { body?: Node }).body;
  if (body !== undefined) {
    visit(state, body, [fn], inner);
  }
}

function inTest(state: State, call: CallExpression, test: TestBuilder): void {
  const name = calleeName(call.callee);
  if (name !== null) {
    test.calls.add(name);
  }
  if (runtimeSkip(call, test.skipHandles)) {
    test.markers.push({
      line: lineAt(state, call),
      kind: "skip",
      condition: null,
      text: capText(textOf(state, call)),
    });
  }
  if (name === "toMatchInlineSnapshot" || name === "toThrowErrorMatchingInlineSnapshot") {
    const arg = call.arguments[0] as Node | undefined;
    const value = arg === undefined ? "" : state.source.slice(arg.start ?? 0, arg.end ?? 0);
    test.inlineSnapshots.push({
      line: lineAt(state, call),
      value: value.replace(/\s+/g, " ").trim(),
    });
  }
}

function visitCall(
  state: State,
  call: CallExpression,
  parents: readonly Node[],
  frame: Frame,
): boolean {
  const shape = testCallShape(call);
  if (shape !== null) {
    visitTestCall(state, call, shape, frame);
    return true;
  }
  const line = lineAt(state, call);
  const mock = mockOf(call, parents, (n) => textOf(state, n));
  if (mock !== null) {
    (frame.test?.mocks ?? state.fileMocks).push({ ...mock, line });
  }
  const sink = frame.test ?? frame.helper;
  if (sink !== null) {
    const assertion = recognizeAssertion(call, line, {
      source: state.source,
      comments: state.comments,
      localCalls: frame.test?.localCalls ?? new Map(),
    });
    if (assertion !== null) {
      sink.assertions.push(assertion);
    }
  }
  if (frame.test !== null) {
    inTest(state, call, frame.test);
  }
  readsOfCall(state, call, frame);
  return false;
}

function visit(state: State, node: Node, parents: readonly Node[], frame: Frame): void {
  if (node.type === "CallExpression" && visitCall(state, node, parents, frame)) {
    return;
  }
  visitOther(state, node, parents, frame);
  const imported = importOf(node, (n) => lineAt(state, n));
  if (imported !== null) {
    state.imports.push(imported.fact);
    if (imported.raw !== null) {
      state.reads.push({ ...imported.raw, text: capText(textOf(state, node)) });
    }
  }
  const isFn = /Function|Method/.test(node.type) && node.type !== "FunctionTypeAnnotation";
  const inner: Frame = isFn ? { ...frame, params: paramNames(node) } : frame;
  const next = [...parents, node];
  eachChild(node, (child) => visit(state, child, next, inner));
}

/** Top-level helper functions: `function f() {}` and `const f = () => {}`, exported or not. */
function topLevelFunctions(ast: File): Array<{ name: string; fn: Node; at: Node }> {
  const out: Array<{ name: string; fn: Node; at: Node }> = [];
  for (const raw of ast.program.body) {
    const stmt =
      raw.type === "ExportNamedDeclaration" || raw.type === "ExportDefaultDeclaration"
        ? raw.declaration
        : raw;
    if (stmt?.type === "FunctionDeclaration" && stmt.id) {
      out.push({ name: stmt.id.name, fn: stmt, at: raw });
    } else if (stmt?.type === "VariableDeclaration") {
      for (const d of stmt.declarations) {
        const init = d.init ? unwrap(d.init) : null;
        if (
          d.id.type === "Identifier" &&
          (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
        ) {
          out.push({ name: d.id.name, fn: init, at: raw });
        }
      }
    }
  }
  return out;
}

function collectConsts(ast: File): Map<string, Node> {
  const consts = new Map<string, Node>();
  const visitNode = (node: Node): void => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
      consts.set(node.id.name, node.init);
    }
    eachChild(node, visitNode);
  };
  visitNode(ast.program);
  return consts;
}

function factsOf(
  ast: File,
  source: string,
  comments: CommentRanges,
  commentFacts: CommentFact[],
): FactsResult {
  const state: State = {
    source,
    index: lineIndex(source),
    comments,
    consts: collectConsts(ast),
    tests: [],
    helpers: [],
    reads: [],
    probes: [],
    imports: [],
    fileMocks: [],
  };
  const helperNodes = new Map(topLevelFunctions(ast).map((h) => [h.fn, h]));
  const root: Frame = { suites: [], test: null, helper: null, params: [] };
  for (const stmt of ast.program.body) {
    const owned = [...helperNodes.values()].find((h) => h.at === stmt);
    if (owned === undefined) {
      visit(state, stmt, [ast.program], root);
      continue;
    }
    for (const h of [...helperNodes.values()].filter((x) => x.at === stmt)) {
      const builder: HelperBuilder = { assertions: [], readsParam: null };
      visitFunctionBody(state, h.fn, { ...root, helper: builder });
      state.helpers.push({ name: h.name, line: lineAt(state, h.fn), ...builder });
    }
  }
  const definitions: DefinitionFact[] = definitionsOf(
    ast,
    (n) => lineAt(state, n),
    (n) => lineOf(state.index, Math.max(n.start ?? 0, (n.end ?? 1) - 1)),
  );
  return {
    kind: "ok",
    facts: {
      tests: state.tests,
      helpers: state.helpers,
      comments: commentFacts,
      imports: state.imports,
      reads: state.reads,
      probes: state.probes,
      definitions,
      fileMarkers: [],
      fileMocks: state.fileMocks,
      importedNames: [],
      hooks: [],
    },
  };
}

function commentText(value: string): string {
  return value
    .split("\n")
    .map((l) => l.replace(/^\s*\*?/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Facts for one version of a JS/TS file. `text` is decoded, without a BOM. Never throws. */
export function jsFacts(path: string, text: string): FactsResult {
  if (text.length > MAX_FACT_BYTES) {
    return { kind: "skipped", reason: "too-large", detail: "over 4 MiB" };
  }
  const parsed = parseJs(path, text);
  if (parsed.kind === "error") {
    return { kind: "skipped", reason: "parse-error", detail: parsed.message };
  }
  const ast = parsed.ast;
  const raw = ast.comments ?? [];
  const index = lineIndex(text);
  const comments = raw.map((c) => ({ start: c.start ?? 0, end: c.end ?? 0 }));
  const commentFacts = raw.map((c) => ({
    line: lineOf(index, c.start ?? 0),
    text: capText(commentText(c.value)),
  }));
  return factsOf(ast, text, comments, commentFacts);
}
