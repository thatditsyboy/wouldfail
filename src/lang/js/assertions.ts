/**
 * The assertion recognizer for JS/TS tests (03 §3.1 table): jest and vitest `expect` chains,
 * `node:assert`, chai's chained `expect`, testing-library queries and `expectTypeOf`. Each
 * recognised call becomes an {@link AssertionFact} with its strength level, normalised subject
 * and expected value, and the T05 tautology pattern it matches, if any.
 */
import type { CallExpression, Node } from "@babel/types";
import type { AssertionFact, AssertLevel, Tautology } from "../../core/test-facts.ts";
import {
  type CommentRanges,
  calleeName,
  containsCall,
  eachChild,
  isLiteral,
  memberPath,
  normalText,
  propertyName,
  unwrap,
} from "./ast-util.ts";

const LEVEL4 = new Set([
  "toBe",
  "toEqual",
  "toStrictEqual",
  "toHaveBeenCalledWith",
  "toHaveBeenNthCalledWith",
  "toHaveBeenLastCalledWith",
  "toBeCalledWith",
  "toHaveReturnedWith",
  "toHaveLength",
  "toBeNull",
  "toBeUndefined",
  "toBeNaN",
  "equal",
  "equals",
  "eql",
  "lengthOf",
  "strictEqual",
  "deepEqual",
  "deepStrictEqual",
]);
const LEVEL3 = new Set([
  "toMatchObject",
  "toContain",
  "toContainEqual",
  "toMatch",
  "toHaveBeenCalledTimes",
  "toBeCalledTimes",
  "include",
  "includes",
  "contain",
  "contains",
  "match",
  "members",
  "keys",
  "property",
]);
const LEVEL1 = new Set(["toBeTruthy", "toBeFalsy", "toBeDefined", "ok", "exist"]);
export const SNAPSHOT_MATCHERS = new Set([
  "toMatchSnapshot",
  "toMatchInlineSnapshot",
  "toMatchFileSnapshot",
  "toThrowErrorMatchingSnapshot",
  "toThrowErrorMatchingInlineSnapshot",
]);
const THROWS = new Set(["toThrow", "toThrowError", "throw", "throws", "rejects", "rejectedWith"]);
const CHAIN_WORDS = new Set([
  "not",
  "resolves",
  "rejects",
  "to",
  "be",
  "been",
  "is",
  "that",
  "which",
  "and",
  "has",
  "have",
  "with",
  "at",
  "of",
  "same",
  "deep",
  "nested",
  "own",
  "ordered",
  "any",
  "all",
  "eventually",
  "does",
  "still",
]);
const ASYMMETRIC: Readonly<Record<string, AssertLevel>> = {
  any: 2,
  anything: 1,
  objectContaining: 3,
  arrayContaining: 3,
  stringContaining: 3,
  stringMatching: 3,
  closeTo: 3,
};

/** Levels of the `node:assert` functions (`assert.x(...)`, `t.assert.x(...)`). */
const NODE_ASSERT: Readonly<Record<string, AssertLevel>> = {
  equal: 4,
  strictEqual: 4,
  deepEqual: 4,
  deepStrictEqual: 4,
  partialDeepStrictEqual: 3,
  match: 3,
  ok: 1,
  notEqual: 1,
  notStrictEqual: 1,
  notDeepEqual: 1,
  notDeepStrictEqual: 1,
  doesNotThrow: 1,
  doesNotReject: 1,
  doesNotMatch: 1,
  fail: 1,
  ifError: 1,
};

export interface RecognizeContext {
  readonly source: string;
  readonly comments: CommentRanges;
  /** Locals bound to a call in the current test (`const exp = f(a)`), by name → call text. */
  readonly localCalls: ReadonlyMap<string, string>;
}

interface Shape {
  readonly matcher: string;
  readonly negated: boolean;
  readonly level: AssertLevel;
  readonly subject: Node | null;
  readonly expected: Node | null;
  readonly snapshot: boolean;
}

function numberArg(node: Node | undefined): number | null {
  const n = node === undefined ? null : unwrap(node);
  return n?.type === "NumericLiteral" ? n.value : null;
}

/** An asymmetric matcher in the expected value lowers the level (`toEqual(expect.any(X))`). */
function asymmetricLevel(node: Node | null): AssertLevel | null {
  const n = node === null ? null : unwrap(node);
  if (n?.type !== "CallExpression") {
    return null;
  }
  const path = memberPath(n.callee);
  const name = path?.startsWith("expect.") ? path.slice("expect.".length) : null;
  return name === null ? null : (ASYMMETRIC[name] ?? null);
}

function baseLevel(matcher: string, args: readonly Node[]): AssertLevel {
  if (THROWS.has(matcher)) {
    return args.length > 0 ? 4 : 2;
  }
  if (matcher === "toBeCloseTo") {
    const digits = numberArg(args[1]);
    return digits === null || digits >= 2 ? 4 : 3;
  }
  if (matcher === "toHaveProperty") {
    return args.length >= 2 ? 4 : 3;
  }
  if (SNAPSHOT_MATCHERS.has(matcher) || matcher.startsWith("toEqualTypeOf")) {
    return 2;
  }
  if (LEVEL4.has(matcher)) {
    return 4;
  }
  if (LEVEL3.has(matcher)) {
    return 3;
  }
  // Everything else (`toBeGreaterThan`, jest-dom's `toHaveClass`, chai's `above`) is level 2.
  return LEVEL1.has(matcher) ? 1 : 2;
}

function negatedLevel(matcher: string, level: AssertLevel): AssertLevel {
  if (matcher === "toHaveBeenCalled" || matcher === "toBeCalled") {
    return 3;
  }
  return level === 0 ? 0 : 1;
}

/** `expect(x)[.not|.resolves|...].matcher(args)` and chai's `expect(x).to.deep.equal(y)`. */
function expectShape(call: CallExpression): Shape | null {
  const callee = unwrap(call.callee);
  const matcher = propertyName(callee);
  if (
    matcher === null ||
    (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression")
  ) {
    return null;
  }
  let object: Node = unwrap(callee.object);
  let negated = false;
  const words: string[] = [];
  while (object.type === "MemberExpression" || object.type === "OptionalMemberExpression") {
    const word = propertyName(object);
    if (word === null) {
      return null;
    }
    words.push(word);
    negated = negated !== (word === "not");
    object = unwrap(object.object);
  }
  if (object.type !== "CallExpression" && object.type !== "OptionalCallExpression") {
    return null;
  }
  const root = memberPath(object.callee);
  if (
    root !== "expect" &&
    root !== "expect.soft" &&
    root !== "chai.expect" &&
    root !== "expectTypeOf"
  ) {
    return null;
  }
  // expect-type chains walk the type (`.returns`, `.parameter(0)`); every other chain is words.
  if (root !== "expectTypeOf" && words.some((w) => !CHAIN_WORDS.has(w))) {
    return null;
  }
  const args = call.arguments as Node[];
  const expected = args[0] ?? null;
  const subject = (object.arguments[0] as Node | undefined) ?? null;
  let level = root === "expectTypeOf" ? 2 : baseLevel(matcher, args);
  const lowered = asymmetricLevel(expected);
  if (lowered !== null && lowered < level) {
    level = lowered;
  }
  if (negated) {
    level = negatedLevel(matcher, level);
  }
  return { matcher, negated, level, subject, expected, snapshot: SNAPSHOT_MATCHERS.has(matcher) };
}

/** `assert(x)`, `assert.equal(a, b)`, `t.assert.ok(x)`, `expect.assertions(n)`. */
function functionShape(call: CallExpression): Shape | null {
  const path = memberPath(call.callee);
  if (path === null) {
    return null;
  }
  const args = call.arguments as Node[];
  if (path === "expect.assertions" || path === "expect.hasAssertions") {
    return {
      matcher: path,
      negated: false,
      level: 1,
      subject: null,
      expected: null,
      snapshot: false,
    };
  }
  const parts = path.split(".");
  const fn = parts[parts.length - 1] ?? "";
  if (path === "assert" || path === "console.assert") {
    return {
      matcher: "assert",
      negated: false,
      level: 1,
      subject: args[0] ?? null,
      expected: null,
      snapshot: false,
    };
  }
  if (parts.length >= 2 && parts[parts.length - 2] === "assert") {
    const level = fn === "throws" || fn === "rejects" ? (args.length > 1 ? 4 : 2) : NODE_ASSERT[fn];
    if (level === undefined) {
      return null;
    }
    return {
      matcher: `assert.${fn}`,
      negated: fn.startsWith("not"),
      level,
      subject: args[0] ?? null,
      expected: args[1] ?? null,
      snapshot: false,
    };
  }
  if (/^(get|find)(All)?By[A-Z]/.test(fn)) {
    return {
      matcher: fn,
      negated: false,
      level: 2,
      subject: null,
      expected: null,
      snapshot: false,
    };
  }
  return null;
}

function tautologyOf(shape: Shape, ctx: RecognizeContext): Tautology | null {
  const { subject, expected } = shape;
  if (shape.negated || subject === null || expected === null || shape.snapshot) {
    return null;
  }
  if (isLiteral(subject) && isLiteral(expected) && shape.level >= 3) {
    return "literal";
  }
  const equalMatcher =
    /^(toBe|toEqual|toStrictEqual|equal|eql|assert\.(equal|strictEqual|deepEqual|deepStrictEqual))$/;
  if (!equalMatcher.test(shape.matcher)) {
    return null;
  }
  const left = normalText(ctx.source, subject, ctx.comments);
  const right = normalText(ctx.source, expected, ctx.comments);
  if (left === right) {
    return containsCall(subject) ? "self-derived" : "same";
  }
  const bound = unwrap(expected);
  if (bound.type === "Identifier" && ctx.localCalls.get(bound.name) === left) {
    return "self-derived";
  }
  return null;
}

function callsIn(node: Node | null): string[] {
  const out = new Set<string>();
  const visit = (n: Node): void => {
    if (
      n.type === "CallExpression" ||
      n.type === "OptionalCallExpression" ||
      n.type === "NewExpression"
    ) {
      const name = calleeName(n.callee);
      if (name !== null) {
        out.add(name);
      }
    }
    eachChild(n, visit);
  };
  if (node !== null) {
    visit(node);
  }
  return [...out].sort();
}

/** The assertion this call makes, or null when it is not one. */
export function recognizeAssertion(
  call: CallExpression,
  line: number,
  ctx: RecognizeContext,
): AssertionFact | null {
  const shape = expectShape(call) ?? functionShape(call);
  if (shape === null) {
    return null;
  }
  const text = (n: Node | null) => (n === null ? null : normalText(ctx.source, n, ctx.comments));
  return {
    line,
    level: shape.level,
    matcher:
      shape.negated && !shape.matcher.startsWith("assert.")
        ? `not.${shape.matcher}`
        : shape.matcher,
    subject: text(shape.subject),
    expected: text(shape.expected),
    snapshot: shape.snapshot,
    tautology: tautologyOf(shape, ctx),
    calls: callsIn(shape.subject),
    tolerance: null,
    text: normalText(ctx.source, call, ctx.comments),
  };
}
