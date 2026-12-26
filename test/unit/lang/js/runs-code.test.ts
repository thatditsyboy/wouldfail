/**
 * PE-28 as amended: whether a changed line holds code that runs. A change that runs and gives no
 * break is "nothing was measured"; only types, comments and brackets are "nothing to check".
 */
import { describe, expect, it } from "vitest";
import { generateJs } from "../../../../src/lang/js/generate.ts";

const OPERATORS = new Set(["arithmetic", "boundary", "constant", "negate"] as const);

function generated(text: string, path = "src/a.ts", changed?: readonly number[]) {
  const lines = text.split("\n").map((_, i) => i + 1);
  const r = generateJs(path, text, changed ?? lines, { operators: OPERATORS, skipCalls: [] });
  if (r.kind !== "ok") {
    throw new Error(r.message);
  }
  return r;
}
const runs = (text: string, path?: string, changed?: readonly number[]) =>
  generated(text, path, changed).executable;

describe("enums and namespaces", () => {
  it.each([
    "enum E { A = 1, B = 2 }",
    'export enum E {\n  A = "a",\n}',
    "const enum E { A = 1 }",
    "namespace N { export const x = 1; }",
    "namespace N { export namespace M { export const x = 1; } }",
  ])("%s runs", (text) => {
    expect(runs(text)).toBe(true);
  });

  it("a changed enum value runs, and gives no break when it is a literal", () => {
    const text = 'export enum E {\n  A = "a",\n  B = "b",\n}\n';
    const r = generated(text, "src/a.ts", [2]);
    expect(r.executable).toBe(true);
    expect(r.candidates).toEqual([]);
  });

  it("a computed enum value gives breaks", () => {
    const found = generated("enum E { A = size() + 2 }").candidates;
    expect(found.map((c) => [c.operator, c.replacement])).toEqual([["arithmetic", "-"]]);
  });

  it.each([
    "declare enum E { A = 1 }",
    "export declare const enum E { A = 1 }",
    "declare namespace N { const x: 1; }",
    "namespace N { export interface I { a: 1 }\n type T = 1; }",
    "namespace N { namespace M { type T = 1; } }",
  ])("%s is type-only", (text) => {
    expect(runs(text)).toBe(false);
  });
});

describe("imports", () => {
  it.each([
    'import a from "./a";',
    'import { a } from "./a";',
    'import { type A, b } from "./a";',
    'import * as a from "./a";',
    'import "./a";',
    'export * from "./a";',
    'export { a } from "./a";',
    'const a = require("./a");',
    'require("./a");',
    'const a = await import("./a");',
  ])("%s loads a module, in TS and JS", (text) => {
    expect(runs(text)).toBe(true);
    if (!text.includes("type")) {
      expect(runs(text, "src/a.js")).toBe(true);
    }
    // It still gets no break: an import is on the skip list.
    expect(generated(text).candidates).toEqual([]);
  });

  it('import a = require("./a") loads a module', () => {
    expect(runs('import a = require("./a");')).toBe(true);
  });

  it.each([
    'import type { A } from "./a";',
    'import type A from "./a";',
    'import { type A, type B } from "./a";',
    'import type a = require("./a");',
    'export type { A } from "./a";',
    'export { type A } from "./a";',
    'export type * from "./a";',
    'let x: import("./a").T;',
  ])("%s is type-only", (text) => {
    expect(runs(text)).toBe(false);
  });

  it("in a list, only a line that is nothing but a type name is type-only", () => {
    const text = 'import {\n  a,\n  type B,\n  type C as D, e,\n} from "./a";\n';
    expect([2, 3, 4, 5].map((line) => runs(text, "src/a.ts", [line]))).toEqual([
      true,
      false,
      true,
      true,
    ]);
  });
});
