// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are JS sources under test, so they hold template syntax as data
// MUT: the JS/TS operator catalogue (06a TC-MUT-001..019, 062, 077, 081, 089; 02 §2.4.1,
// R3b, R19, PLAN §3.6.3). Before → after pairs are normative.
import { describe, expect, it } from "vitest";
import { isLastResort, OPERATOR_PRIORITY } from "../../../../src/core/mutant-types.ts";
import { generateJs } from "../../../../src/lang/js/generate.ts";
import { mutantsOf, planOf, triples } from "../../../harness/mutants.ts";

const fn = (body: string) =>
  `export function f(a, b, c, x, qty, limit, role, total, rate, n) {\n${body}\n}\n`;
const of = (body: string, operator: string, path = "src/a.js") =>
  triples(mutantsOf(fn(body), path).filter((m) => m.operator === operator));

describe("boundary, equality, logical, boolean", () => {
  it("TC-MUT-001 boundary, TS/JS", () => {
    expect(of("if (qty <= limit) return 1;", "boundary")).toEqual(["boundary <= -> <"]);
    expect(of("return a < b;", "boundary")).toEqual(["boundary < -> <="]);
    expect(of("return a > b;", "boundary")).toEqual(["boundary > -> >="]);
    expect(of("return a >= b;", "boundary")).toEqual(["boundary >= -> >"]);
    const m = mutantsOf(fn("if (a <= b) g();"), "src/a.ts").find((x) => x.operator === "boundary");
    expect(m?.lineText.mutated).toBe("if (a < b) g();");
    expect(m?.lineText.mutated).toContain("a < b");
  });

  it("TC-MUT-003 equality, TS/JS", () => {
    expect(of('return role === "admin";', "equality")).toEqual(["equality === -> !=="]);
    expect(of("return a !== b;", "equality")).toEqual(["equality !== -> ==="]);
    expect(of("return a == b;", "equality")).toEqual(["equality == -> !="]);
    expect(of("return a != b;", "equality")).toEqual(["equality != -> =="]);
    const m = mutantsOf(fn('return role === "admin";')).find((x) => x.operator === "equality");
    expect(m?.lineText.mutated).toBe('return role !== "admin";');
  });

  it("TC-MUT-005 logical incl. ?? → && (R19); logical assignment generates nothing", () => {
    expect(of("return a && b;", "logical")).toEqual(["logical && -> ||"]);
    expect(of("return a || b;", "logical")).toEqual(["logical || -> &&"]);
    const nullish = mutantsOf(fn("return cfg ?? dflt;")).filter((m) => m.operator === "logical");
    expect(triples(nullish)).toEqual(["logical ?? -> &&"]);
    expect(nullish[0]?.lineText.mutated).toBe("return cfg && dflt;");
    expect(mutantsOf(fn("a &&= b; a ||= b; a ??= b;"))).toEqual([]);
  });

  it("a chain of ?? stays valid source: the edit brings the parentheses && needs", () => {
    const logical = (body: string, path?: string) =>
      mutantsOf(fn(body), path)
        .filter((m) => m.operator === "logical")
        .map((m) => [m.status === "invalid", m.lineText.mutated])
        .sort();
    expect(logical("return a ?? b ?? c;")).toEqual([
      [false, "return (a && b) ?? c;"],
      [false, "return (a ?? b) && c;"],
    ]);
    expect(logical("return a ?? b ?? c ?? x;", "src/a.ts")).toEqual([
      [false, "return ((a ?? b) && c) ?? x;"],
      [false, "return (a && b) ?? c ?? x;"],
      [false, "return (a ?? b ?? c) && x;"],
    ]);
    // Parentheses that are there already are enough: only the operator changes.
    expect(logical("return (a ?? b) ?? c;")).toEqual([
      [false, "return (a && b) ?? c;"],
      [false, "return (a ?? b) && c;"],
    ]);
    expect(logical("return a ?? (b ?? c);")).toEqual([
      [false, "return a && (b ?? c);"],
      [false, "return a ?? (b && c);"],
    ]);
    expect(logical("return (a || b) ?? c;")).toEqual([
      [false, "return (a && b) ?? c;"],
      [false, "return (a || b) && c;"],
    ]);
    expect(
      triples(mutantsOf(fn("return (a ?? b) ?? c;")).filter((m) => m.operator === "logical")),
    ).toEqual(["logical ?? -> &&", "logical ?? -> &&"]);
  });

  it("a chain over several lines: each operator belongs to the lines of its own operands", () => {
    const source = fn("return a.x ??\n  b.y ??\n  c;");
    const on = (line: number) =>
      planOf({
        files: { "src/a.js": source },
        changed: { "src/a.js": [line] },
        config: { maxMutantsPerLine: 8 },
      })
        .mutants.filter((m) => m.operator === "logical")
        .map((m) => [m.status === "invalid", m.replacement.replace(/\s+/g, " ")])
        .sort();
    // The last operand is only in the outer expression; the first two are in both.
    expect(on(4)).toEqual([[false, "(a.x ?? b.y) &&"]]);
    expect(on(2)).toHaveLength(2);
  });

  it("TC-MUT-007 boolean: true ↔ false; `return true` is boolean only", () => {
    expect(of("x = true;", "boolean")).toEqual(["boolean true -> false"]);
    expect(of("x = false;", "boolean")).toEqual(["boolean false -> true"]);
    const ret = mutantsOf(fn("return true;"));
    expect(triples(ret)).toEqual(["boolean true -> false"]);
    expect(ret[0]?.lineText.mutated).toBe("return false;");
  });
});

describe("arithmetic and R3b", () => {
  it("TC-MUT-009 arithmetic swaps and exclusions; R3b numeric evidence in TS", () => {
    expect(of("return a + b;", "arithmetic")).toEqual(["arithmetic + -> -"]);
    expect(of("return a - b;", "arithmetic")).toEqual(["arithmetic - -> +"]);
    expect(of("return total * rate;", "arithmetic")).toEqual(["arithmetic * -> /"]);
    expect(of("return a / b;", "arithmetic")).toEqual(["arithmetic / -> *"]);
    expect(of("return a % b;", "arithmetic")).toEqual(["arithmetic % -> *"]);
    expect(of("n += 1;", "arithmetic")).toEqual(["arithmetic += -> -="]);
    expect(of("n -= b;", "arithmetic")).toEqual(["arithmetic -= -> +="]);
    expect(of("n *= b;", "arithmetic")).toEqual(["arithmetic *= -> /="]);
    expect(of("n /= b;", "arithmetic")).toEqual(["arithmetic /= -> *="]);
    for (const none of [
      'return "a" + x;',
      "return `t` + x;",
      "return a ** b;",
      "return -x;",
      'x += "s";',
    ]) {
      expect(of(none, "arithmetic"), none).toEqual([]);
    }
    // R3b: `.ts` needs a numeric-evident operand; the same line in `.js` is mutated.
    expect(of("return a + b;", "arithmetic", "src/a.ts")).toEqual([]);
    expect(of("return a + b;", "arithmetic", "src/a.js")).toEqual(["arithmetic + -> -"]);
    for (const evident of [
      "return a + 1;",
      "return a + b * c;",
      "return a + b.length;",
      "return a + Math.PI;",
      "return a + Math.floor(b);",
      "return a + +b;",
    ]) {
      expect(of(evident, "arithmetic", "src/a.ts"), evident).toContain("arithmetic + -> -");
    }
    const annotated = mutantsOf(
      "export function g(a: number, b) {\n  const c: number = 2;\n  return a + b + c;\n}\n",
      "src/a.ts",
    );
    expect(triples(annotated.filter((m) => m.operator === "arithmetic"))).toEqual([
      "arithmetic + -> -",
      "arithmetic + -> -",
    ]);
  });

  it("TC-MUT-062 (b) R3 rewrite: string operands get no `-` and no `return 0` in TS", () => {
    const label = mutantsOf(
      "export function label(name: string, suffix: string): string { return name + suffix }\n",
      "src/a.ts",
    );
    expect(label.filter((m) => m.operator === "arithmetic")).toEqual([]);
    expect(label.filter((m) => m.replacement === "0")).toEqual([]);
    const next = mutantsOf(
      "export function next(count: number) { return count + 1 }\n",
      "src/a.ts",
    );
    expect(triples(next.filter((m) => m.operator === "arithmetic"))).toEqual(["arithmetic + -> -"]);
    expect(triples(next.filter((m) => m.operator === "return"))).toEqual(["return count + 1 -> 0"]);
  });
});

describe("return, negate, delete", () => {
  const ret = (body: string, path: string, head = "export function f(a, b, items, user, x)") =>
    triples(mutantsOf(`${head} {\n${body}\n}\n`, path).filter((m) => m.operator === "return"));

  it("TC-MUT-011 return replacement by kind (.js and .ts)", () => {
    for (const path of ["src/a.js", "src/a.ts"]) {
      expect(ret("return 42;", path)).toEqual(["return 42 -> 0"]);
      expect(ret("return a * b;", path)).toEqual(["return a * b -> 0"]);
      expect(ret("return 0;", path)).toEqual(["return 0 -> 1"]);
      expect(ret('return "x";', path)).toEqual(['return "x" -> ""']);
      expect(ret("return `t${a}`;", path)).toEqual(['return `t${a}` -> ""']);
      expect(ret('return "";', path)).toEqual(['return "" -> "wouldfail"']);
      expect(ret("return [a, b];", path)).toEqual(["return [a, b] -> []"]);
      for (const call of ["map", "filter", "slice", "concat", "flat", "flatMap"]) {
        expect(ret(`return items.${call}(a);`, path)).toEqual([`return items.${call}(a) -> []`]);
      }
      for (const call of ["Array.from", "Object.keys", "Object.values", "Object.entries"]) {
        expect(ret(`return ${call}(a);`, path)).toEqual([`return ${call}(a) -> []`]);
      }
    }
    expect(ret("return user;", "src/a.js")).toEqual(["return user -> undefined"]);
    expect(ret("return user;", "src/a.ts")).toEqual(["return user -> undefined!"]);
    expect(ret("return user;", "src/a.ts", "export function f(user): User | null")).toEqual([
      "return user -> null",
    ]);
    // R3b: in TS, `return x + y` → `0` only with a numeric-evident operand.
    expect(ret("return a + b;", "src/a.ts")).toEqual(["return a + b -> undefined!"]);
    expect(ret("return a + 1;", "src/a.ts")).toEqual(["return a + 1 -> 0"]);
    expect(ret("return a + b;", "src/a.js")).toEqual(["return a + b -> 0"]);
  });

  it("TC-MUT-012 return exclusions", () => {
    for (const body of [
      "return;",
      "return undefined;",
      "return null;",
      "return void 0;",
      "return true;",
    ]) {
      expect(ret(body, "src/a.ts"), body).toEqual([]);
    }
    expect(
      triples(
        mutantsOf("export function* g(a) {\n  return a;\n}\n").filter(
          (m) => m.operator === "return",
        ),
      ),
    ).toEqual([]);
    expect(
      mutantsOf("export const g = (a) => a;\n").filter((m) => m.operator === "return"),
    ).toEqual([]);
  });

  it("PE-14 every if test also becomes false, a last resort that covers no line by itself", () => {
    const generate = (body: string) => {
      const options = { operators: new Set(OPERATOR_PRIORITY), skipCalls: [] };
      const out = generateJs("src/a.js", `function f(x, y) {\n  ${body}\n}\n`, [2], options);
      if (out.kind !== "ok") {
        throw new Error(out.message);
      }
      return out;
    };
    const last = (body: string) =>
      generate(body)
        .candidates.filter(isLastResort)
        .map((c) => `${c.anchorText} -> ${c.replacement}`);
    expect(last("if (!x) g();")).toEqual(["!x -> false"]);
    expect(last("if (x < y) g(); else if (y) h();")).toEqual(["x < y -> false", "y -> false"]);
    // `if` only: a ternary has no branch to skip.
    expect(last("return x ? 1 : y;")).toEqual([]);
    expect(generate("if (!x) y = 1;").uncovered).toEqual([{ line: 2, reason: "no-mutable-code" }]);
    // Never in the first wave, whatever else is on the line.
    expect(mutantsOf(fn("if (!x) g();")).filter(isLastResort)).toEqual([]);
  });

  it("TC-MUT-015 negate: if, else if, ternary; no ! dropped when already negated", () => {
    expect(of("if (isValid(x)) g();", "negate")).toEqual(["negate isValid(x) -> !(isValid(x))"]);
    const m = mutantsOf(fn("if (isValid(x)) g();")).find((x) => x.operator === "negate");
    expect(m?.lineText.mutated).toBe("if (!(isValid(x))) g();");
    expect(of("if (a) g(); else if (b) h();", "negate")).toEqual([
      "negate a -> !(a)",
      "negate b -> !(b)",
    ]);
    expect(of("return a ? b : c;", "negate")).toEqual(["negate a -> !(a)"]);
    expect(of("if (!x) g();", "negate")).toEqual([]);
  });

  it("TC-MUT-017 delete: call statements; never super, console, assert*, invariant, expect", () => {
    const del = (body: string) => mutantsOf(fn(body)).filter((m) => m.operator === "delete");
    const one = del("cache.clear();");
    expect(triples(one)).toEqual(["delete cache.clear(); -> ;"]);
    expect(one[0]?.lineText.mutated).toBe(";");
    expect(triples(del("a?.b();"))).toEqual(["delete a?.b(); -> ;"]);
    const awaited = mutantsOf("export async function f(x) {\n  await save(x);\n}\n");
    expect(triples(awaited.filter((m) => m.operator === "delete"))).toEqual([
      "delete await save(x); -> ;",
    ]);
    for (const body of [
      'console.log("x");',
      "assert(x);",
      "assert.equal(a, b);",
      "console.assert(a);",
      "invariant(x);",
      "expect(a).toBe(b);",
      "expect(a).not.toBe(b);",
    ]) {
      expect(del(body), body).toEqual([]);
    }
    // P2-W1: only exact assertion forms; `assertEqual` is an ordinary call, deleted like any other.
    expect(triples(del("assertEqual(a, b);"))).toEqual(["delete assertEqual(a, b); -> ;"]);
    // P4-R1: a `throw` statement is deleted too, also where a body is required.
    const thrown = del('if (a) throw new RangeError("x");\n  throw err;');
    expect(triples(thrown)).toEqual([
      'delete throw new RangeError("x"); -> ;',
      "delete throw err; -> ;",
    ]);
    expect(thrown[0]?.lineText.mutated).toBe("if (a) ;");
    expect(thrown[0]?.status).toBe("not-run");
    const ctor = mutantsOf("class A extends B {\n  constructor() {\n    super();\n  }\n}\n");
    expect(ctor.filter((m) => m.operator === "delete")).toEqual([]);
  });
});

describe("operator toggles and constant", () => {
  const sample = fn(
    "if (qty <= limit && role === 'a') { cache.clear(); }\n  n += 1;\n  x = true;\n  return xs.slice(0, 3);",
  );

  it.each(OPERATOR_PRIORITY.map((op) => [op]))(
    "TC-MUT-019 operators.%s: false removes only that class",
    (op) => {
      const key = (m: { line: number; operator: string; original: string; replacement: string }) =>
        `${m.line} ${m.operator} ${m.original} -> ${m.replacement}`;
      const all = mutantsOf(sample);
      const without = mutantsOf(sample, "src/a.js", { [`operators.${op}`]: false });
      expect(all.some((m) => m.operator === op)).toBe(true);
      expect(without.some((m) => m.operator === op)).toBe(false);
      expect(new Set(without.map(key))).toEqual(
        new Set(all.filter((m) => m.operator !== op).map(key)),
      );
    },
  );

  it("TC-MUT-077 constant, TS/JS must-mutate", () => {
    const c = (body: string) => of(body, "constant", "src/a.ts");
    expect(c("if (attempt > 3) g();")).toEqual(["constant 3 -> 4"]);
    expect(c("return Math.floor(ms / 1000);")).toEqual(["constant 1000 -> 1001"]);
    expect(c("return x === 0;")).toEqual(["constant 0 -> 1"]);
    expect(c("return xs.slice(0, 3);")).toEqual(["constant 0 -> 1", "constant 3 -> 4"]);
    const fortyTwo = mutantsOf(fn("return 42;"), "src/a.ts");
    expect(triples(fortyTwo)).toEqual(["constant 42 -> 43", "return 42 -> 0"]);
    expect(c("for (let i = 0; i < 10; i++) g(i);")).toEqual(["constant 10 -> 11"]);
    const neg = mutantsOf(fn("return x > -1;"), "src/a.ts").filter(
      (m) => m.operator === "constant",
    );
    expect(triples(neg)).toEqual(["constant 1 -> 2"]);
    expect(neg[0]?.lineText.mutated).toBe("return x > -2;");
    expect(c("return x > 0x1f;")).toEqual(["constant 0x1f -> 0x20"]);
    expect(c("return x > 1_000;")).toEqual(["constant 1_000 -> 1001"]);
  });

  it("TC-MUT-081 constant priority and the per-line cap", () => {
    expect([...OPERATOR_PRIORITY]).toEqual([
      "boundary",
      "equality",
      "negate",
      "logical",
      "return",
      "arithmetic",
      "constant",
      "boolean",
      "delete",
    ]);
    const capped = (body: string) =>
      triples(
        mutantsOf(fn(body), "src/a.ts", { maxMutantsPerLine: 2 }).filter(
          (m) => m.status === "not-run",
        ),
      );
    expect(capped("if (x > 10) return total * 2;").sort()).toEqual(
      ["boundary > -> >=", "negate x > 10 -> !(x > 10)"].sort(),
    );
    // The `return` class outranks both; of the rest, `constant` is kept before `boolean`.
    const line2 = capped("return f(3, true);");
    expect(line2).toContain("constant 3 -> 4");
    expect(line2).not.toContain("boolean true -> false");
    const single = triples(
      mutantsOf(fn("g(3, true);"), "src/a.ts", { maxMutantsPerLine: 1 }).filter(
        (m) => m.status === "not-run",
      ),
    );
    expect(single).toEqual(["constant 3 -> 4"]);
  });
});
