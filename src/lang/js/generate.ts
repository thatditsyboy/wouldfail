/**
 * JS/TS candidate generation for one source file (02 §2.3, §2.4.1): parse, walk the AST with
 * the skip-list context, emit every operator candidate whose anchor overlaps a changed line, and
 * collect the suppression comments. Sampling, suppression and identity happen in mutate/.
 */
import type { File, Node } from "@babel/types";
import { type LineIndex, lineIndex, lineOf } from "../../core/lines.ts";
import {
  type Candidate,
  type ContextSkip,
  type FileCandidates,
  type GenerateOptions,
  isLastResort,
  type LanguageGenerator,
  type Operator,
  type UncoveredLine,
} from "../../core/mutant-types.ts";
import { effectiveChanged, type OverlapContext, type Span } from "./anchors.ts";
import { codeLines, directives } from "./directives.ts";
import { isClassNode, isFunctionNode, joinScope, MODULE_SCOPE, scopeName } from "./names.ts";
import { numberIdentifiers } from "./numeric.ts";
import {
  assignmentCandidates,
  binaryCandidates,
  booleanCandidates,
  constantCandidates,
  deleteCandidates,
  type Frame,
  logicalCandidates,
  negateCandidates,
  returnCandidates,
  type Site,
} from "./operators.ts";
import { isTypeScript, parseJs, parsesWith } from "./parse.ts";
import {
  isAssertionCall,
  isLiteralConstant,
  isLoggingCall,
  isRequireCall,
  isTypeOnly,
  LOGGING_CALLS,
  TYPE_KEYS,
} from "./skip.ts";

interface Ctx {
  /** The skip-list context this code is in, if any (P2-W1: never crosses a function boundary). */
  readonly skip: ContextSkip | null;
  readonly noConstant: boolean;
  readonly scope: string;
  readonly fn: Node | null;
}

interface State {
  readonly text: string;
  readonly path: string;
  readonly ts: boolean;
  readonly index: LineIndex;
  readonly overlap: OverlapContext;
  readonly operators: ReadonlySet<Operator>;
  readonly logging: readonly string[];
  readonly frames: Frame[];
  readonly out: Candidate[];
  readonly numbers: WeakMap<Node, ReadonlySet<string>>;
  /** Spans of skip-list contexts, for the per-line accounting (P2-W1). */
  readonly skips: Array<{
    readonly start: number;
    readonly end: number;
    readonly reason: ContextSkip;
  }>;
  /** Assignments and updates in the arguments of logging and assertion calls. */
  readonly stores: Span[];
  /** Changed lines that some emitted candidate's anchor covers. */
  readonly covered: Set<number>;
}

const NON_CHILD_KEYS: ReadonlySet<string> = new Set([
  "type",
  "start",
  "end",
  "loc",
  "range",
  "extra",
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "tokens",
  "errors",
]);

const SKIPPED_STATEMENTS: ReadonlySet<string> = new Set([
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ImportExpression",
  "TSImportEqualsDeclaration",
]);

/** Function block bodies and class bodies, sorted by start (02 §2.3 subtraction). */
function bodySpans(ast: File): Span[] {
  const spans: Span[] = [];
  const visit = (node: Node): void => {
    if (isFunctionNode(node) || isClassNode(node)) {
      const body = (node as { body?: Node | readonly Node[] }).body;
      if (body !== undefined && !Array.isArray(body)) {
        const block = body as Node;
        if (block.type === "BlockStatement" || block.type === "ClassBody") {
          spans.push({ start: block.start ?? 0, end: block.end ?? 0 });
        }
      }
    }
    forEachChild(node, (child) => visit(child));
  };
  visit(ast.program);
  return spans.sort((a, b) => a.start - b.start);
}

function forEachChild(node: Node, fn: (child: Node, key: string) => void): void {
  for (const key of Object.keys(node)) {
    if (NON_CHILD_KEYS.has(key)) {
      continue;
    }
    const value = (node as unknown as Record<string, unknown>)[key];
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child !== null && typeof child === "object" && typeof child.type === "string") {
        fn(child as Node, key);
      }
    }
  }
}

function isTopLevelDeclarator(frames: readonly Frame[]): boolean {
  const decl = frames[frames.length - 2]?.node;
  const owner = frames[frames.length - 3]?.node;
  const outer = frames[frames.length - 4]?.node;
  return (
    decl?.type === "VariableDeclaration" &&
    (owner?.type === "Program" ||
      (owner?.type === "ExportNamedDeclaration" && outer?.type === "Program"))
  );
}

/** Context for the children of `node`. */
function enter(node: Node, ctx: Ctx, frames: readonly Frame[]): Ctx {
  if (
    SKIPPED_STATEMENTS.has(node.type) ||
    (node.type === "ExportNamedDeclaration" && node.source)
  ) {
    return { ...ctx, skip: ctx.skip ?? "import" };
  }
  if (isFunctionNode(node) || isClassNode(node)) {
    const name = scopeName(node, frames[frames.length - 2]?.node);
    return {
      ...ctx,
      scope: joinScope(ctx.scope, name),
      fn: isFunctionNode(node) ? node : ctx.fn,
      noConstant: false,
      // P2-W1: a function passed to a logging or assertion call is ordinary code.
      skip: isFunctionNode(node) ? null : ctx.skip,
    };
  }
  if (
    node.type === "VariableDeclarator" &&
    isTopLevelDeclarator(frames) &&
    isLiteralConstant(node.init)
  ) {
    return { ...ctx, skip: ctx.skip ?? "literal-constant" };
  }
  if (node.type === "TSEnumMember" && isLiteralConstant(node.initializer)) {
    return { ...ctx, skip: ctx.skip ?? "literal-constant" };
  }
  return ctx;
}

/** The skip-list context a call's arguments are in, if any. */
function callSkip(node: Node, logging: readonly string[]): ContextSkip | null {
  if (
    node.type !== "CallExpression" &&
    node.type !== "OptionalCallExpression" &&
    node.type !== "NewExpression"
  ) {
    return null;
  }
  if (isRequireCall(node.callee)) {
    return "import";
  }
  if (isAssertionCall(node.callee)) {
    return "assertion";
  }
  return isLoggingCall(node.callee, logging) ? "logging" : null;
}

/** The skip-list rule a call statement falls under (`console.log(...);`, `await assert(...);`). */
function statementSkip(node: Node, logging: readonly string[]): ContextSkip | null {
  if (node.type !== "ExpressionStatement") {
    return null;
  }
  const expr =
    node.expression.type === "AwaitExpression" ? node.expression.argument : node.expression;
  return callSkip(expr, logging);
}

/** Context for one child key of `node`. */
function childCtx(node: Node, key: string, ctx: Ctx, logging: readonly string[]): Ctx {
  const call = key === "arguments" ? callSkip(node, logging) : null;
  if (call !== null) {
    return { ...ctx, skip: ctx.skip ?? call };
  }
  if (
    (node.type === "ForStatement" && (key === "init" || key === "update")) ||
    (node.type === "AssignmentPattern" && key === "right")
  ) {
    return { ...ctx, noConstant: true };
  }
  return ctx;
}

const GENERATORS = [
  binaryCandidates,
  assignmentCandidates,
  logicalCandidates,
  negateCandidates,
  returnCandidates,
  deleteCandidates,
  booleanCandidates,
  constantCandidates,
];

function siteFor(state: State, ctx: Ctx): Site {
  const fn = ctx.fn;
  return {
    text: state.text,
    ts: state.ts,
    frames: state.frames,
    logging: state.logging,
    // PLAN §3.6.3 and coordinator ruling P4-R3: `constant` only inside function bodies.
    noConstant: ctx.noConstant || ctx.fn === null,
    numbers: () => numbersOf(state, fn),
    returnType: fn !== null && "returnType" in fn ? ((fn.returnType as Node | null) ?? null) : null,
    generator: fn !== null && "generator" in fn && fn.generator === true,
    emit: (operator, anchor, span, replacement, equivalent) =>
      emit(state, ctx, { operator, anchor, span, replacement, equivalent: equivalent ?? null }),
  };
}

function numbersOf(state: State, fn: Node | null): ReadonlySet<string> {
  if (fn === null) {
    return new Set();
  }
  let found = state.numbers.get(fn);
  if (found === undefined) {
    found = numberIdentifiers(fn);
    state.numbers.set(fn, found);
  }
  return found;
}

interface Emission {
  readonly operator: Operator;
  readonly anchor: Node;
  readonly span: readonly [number, number];
  readonly replacement: string;
  readonly equivalent: "pattern:clamp" | null;
}

function emit(state: State, ctx: Ctx, e: Emission): void {
  const [start, end] = e.span;
  if (ctx.skip !== null || !state.operators.has(e.operator) || end <= start) {
    return;
  }
  if (state.text.slice(start, end) === e.replacement) {
    return;
  }
  const anchor = { start: e.anchor.start ?? 0, end: e.anchor.end ?? 0 };
  const lines = effectiveChanged(state.overlap, anchor);
  if (lines.length === 0) {
    return;
  }
  // A last-resort candidate (PE-14) runs only as an escalation, so it covers no line by itself.
  if (!isLastResort(e)) {
    for (const line of lines) {
      state.covered.add(line);
    }
  }
  state.out.push({
    operator: e.operator,
    start,
    end,
    replacement: e.replacement,
    function: ctx.scope,
    anchorText: state.text.slice(anchor.start, anchor.end),
    anchor: {
      line: lineOf(state.index, anchor.start),
      endLine: lineOf(state.index, Math.max(anchor.start, anchor.end - 1)),
    },
    equivalent: e.equivalent,
  });
}

function noteSkip(state: State, node: Node, reason: ContextSkip): void {
  state.skips.push({ start: node.start ?? 0, end: node.end ?? 0, reason });
}

/**
 * An assignment or `x++` in the arguments of a logging or assertion call. What it stores is used
 * after the call, so it is ordinary code there, as a walrus value is in Python (TC-MUT-099).
 */
const storesInCall = (node: Node, skip: ContextSkip | null): boolean =>
  (skip === "logging" || skip === "assertion") &&
  (node.type === "AssignmentExpression" || node.type === "UpdateExpression");

function visit(state: State, node: Node, key: string, outer: Ctx): void {
  if (isTypeOnly(node)) {
    noteSkip(state, node, "type-only");
    return;
  }
  const stores = storesInCall(node, outer.skip);
  if (stores) {
    state.stores.push({ start: node.start ?? 0, end: node.end ?? 0 });
  }
  const ctx = stores ? { ...outer, skip: null } : outer;
  state.frames.push({ node, key });
  if (ctx.skip === null) {
    const site = siteFor(state, ctx);
    for (const generate of GENERATORS) {
      generate(node, site);
    }
  }
  const inner = enter(node, ctx, state.frames);
  if (inner.skip !== null && ctx.skip === null) {
    noteSkip(state, node, inner.skip);
  }
  const statement = ctx.skip === null ? statementSkip(node, state.logging) : null;
  if (statement !== null) {
    // The whole call statement is never deleted under the skip list, so its lines are skipped.
    noteSkip(state, node, statement);
  }
  forEachChild(node, (child, childKey) => {
    if (TYPE_KEYS.has(childKey)) {
      noteSkip(state, child, "type-only");
      return;
    }
    const next = childCtx(node, childKey, inner, state.logging);
    if (next.skip !== null && inner.skip === null && !isFunctionNode(child)) {
      noteSkip(state, child, next.skip);
    }
    visit(state, child, childKey, next);
  });
  state.frames.pop();
}

/**
 * Changed code lines that no candidate's anchor covers, with the skip-list context that covers
 * them (P2-W1) or `no-mutable-code`. A context covers a line only through its effective lines, so
 * a callback body passed to a logging call is never attributed to the logging rule.
 */
function uncoveredLines(state: State, code: ReadonlySet<number>): UncoveredLine[] {
  const reasons = new Map<number, ContextSkip>();
  // A line that stores something is not left out because it logs: no operator fits it (`x++`).
  const storing = new Set(state.stores.flatMap((span) => effectiveChanged(state.overlap, span)));
  for (const skip of state.skips) {
    const inCall = skip.reason === "logging" || skip.reason === "assertion";
    for (const line of effectiveChanged(state.overlap, skip)) {
      if (!reasons.has(line) && !(inCall && storing.has(line))) {
        reasons.set(line, skip.reason);
      }
    }
  }
  return state.overlap.changed
    .filter((line) => code.has(line) && !state.covered.has(line))
    .map((line) => ({ line, reason: reasons.get(line) ?? "no-mutable-code" }));
}

/** A line of brackets belongs to the code around it. */
const BRACKETS = /^[\s()[\]{},;]*$/;
/** One `type` name on its own line of an import or re-export list. */
const TYPE_NAME = /^\s*type\s+[\w$]+(\s+as\s+[\w$]+)?\s*,?\s*$/;

/**
 * Whether a changed line runs. Types do not; an import does, because it can swap the module behind
 * a name (PE-28 as amended), so a change of only imports is not measured, never nothing to check.
 */
function runsCode(state: State, uncovered: readonly UncoveredLine[]): boolean {
  if (state.covered.size > 0) {
    return true;
  }
  const lines = state.text.split("\n");
  return uncovered.some(({ line, reason }) => {
    const text = lines[line - 1] ?? "";
    const types = reason === "type-only" || (reason === "import" && TYPE_NAME.test(text));
    return !types && !BRACKETS.test(text);
  });
}

/**
 * Candidates and directives for one file. `text` is the decoded source without a BOM;
 * `changed` are the changed lines (ascending).
 */
export function generateJs(
  path: string,
  text: string,
  changed: readonly number[],
  options: GenerateOptions,
): FileCandidates {
  const parsed = parseJs(path, text);
  if (parsed.kind === "error") {
    return { kind: "parse-error", message: parsed.message };
  }
  const index = lineIndex(text);
  const state: State = {
    text,
    path,
    ts: isTypeScript(path),
    index,
    overlap: { index, changed, bodies: bodySpans(parsed.ast) },
    operators: options.operators,
    logging: [...LOGGING_CALLS, ...options.skipCalls],
    frames: [],
    out: [],
    numbers: new WeakMap(),
    skips: [],
    stores: [],
    covered: new Set(),
  };
  const root: Ctx = { skip: null, noConstant: false, scope: MODULE_SCOPE, fn: null };
  visit(state, parsed.ast.program, "program", root);
  const comments = parsed.ast.comments ?? [];
  const uncovered = uncoveredLines(state, codeLines(index, comments));
  return {
    kind: "ok",
    candidates: state.out,
    directives: directives(index, comments),
    uncovered,
    executable: runsCode(state, uncovered),
    validate: (mutated) => parsesWith(mutated, parsed.options),
  };
}

/** Whether mutated source still parses (02 §2.4.2 step 1); a failure makes the mutant invalid. */
export function parsesJs(path: string, text: string): boolean {
  return parseJs(path, text).kind === "ok";
}

export const JS_GENERATOR: LanguageGenerator = { generate: generateJs, validate: parsesJs };
