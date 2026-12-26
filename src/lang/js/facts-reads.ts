/**
 * T11 reads and T12 probes for the JS/TS facts walk (facts.ts): per call and per expression.
 */
import type { CallExpression, Node } from "@babel/types";
import { calleeName, capText, stringValue, unwrap } from "./ast-util.ts";
import { lineAt, textOf } from "./facts-entity.ts";
import type { Frame, State } from "./facts-state.ts";
import {
  envName,
  type FoldScope,
  locationProbe,
  MUTATION_WORDS,
  readOfCall,
  stringifiedBy,
  stringifiedInExpression,
  usedAsCondition,
} from "./probes.ts";

const SOURCE_PATH = /^[\w@./-]+\.(?:[cm]?[jt]sx?|py)$/;
/** Callees that take a path but never read it (path arithmetic, module loading, mocking). */
const NOT_READERS = new Set([
  "join",
  "resolve",
  "relative",
  "dirname",
  "basename",
  "normalize",
  "require",
  "mock",
  "doMock",
  "unmock",
  "URL",
  "fileURLToPath",
  "pathToFileURL",
  "spyOn",
  "existsSync",
  "stat",
  "statSync",
]);
export function readsOfCall(state: State, call: CallExpression, frame: Frame): void {
  const line = lineAt(state, call);
  const text = capText(textOf(state, call));
  const scope: FoldScope = { consts: state.consts, params: frame.params };
  const read = readOfCall(call, scope);
  if (read !== null) {
    if (read.param !== null && frame.helper !== null) {
      frame.helper.readsParam = read.param;
    }
    state.reads.push({ ...read.fact, line, text });
  }
  const target = stringifiedBy(call);
  if (target !== null) {
    state.reads.push({
      line,
      kind: "stringify",
      path: null,
      pathBase: "cwd",
      target,
      argIndex: null,
      text,
    });
  }
  const name = calleeName(call.callee);
  for (const [argIndex, arg] of (call.arguments as Node[]).entries()) {
    const value = stringValue(arg);
    if (
      name !== null &&
      read === null &&
      value !== null &&
      SOURCE_PATH.test(value) &&
      !NOT_READERS.has(name)
    ) {
      state.reads.push({
        line,
        kind: "helper-call",
        path: value,
        pathBase: "cwd",
        target: name,
        argIndex,
        text,
      });
    }
  }
  const probe = locationProbe(call);
  if (probe !== null) {
    state.probes.push({ ...probe, line, text });
  }
}

export function visitOther(state: State, node: Node, parents: readonly Node[], frame: Frame): void {
  const line = lineAt(state, node);
  for (const target of stringifiedInExpression(node)) {
    const text = capText(textOf(state, node));
    state.reads.push({
      line,
      kind: "stringify",
      path: null,
      pathBase: "cwd",
      target,
      argIndex: null,
      text,
    });
  }
  const env = envName(node);
  if (env !== null && MUTATION_WORDS.test(env)) {
    const truthy = usedAsCondition(node, parents);
    state.probes.push({ line, kind: "env", name: env, truthy, text: capText(textOf(state, node)) });
  }
  if (node.type === "BinaryExpression") {
    const probe = locationProbe(node);
    if (probe !== null) {
      state.probes.push({ ...probe, line, text: capText(textOf(state, node)) });
    }
  }
  if (
    node.type === "VariableDeclarator" &&
    frame.test !== null &&
    node.id.type === "Identifier" &&
    node.init
  ) {
    const init = unwrap(node.init);
    if (init.type === "CallExpression") {
      frame.test.localCalls.set(node.id.name, textOf(state, init));
    }
  }
}
