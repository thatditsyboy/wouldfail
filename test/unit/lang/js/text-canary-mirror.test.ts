// PE-52 (member mirror): a comparison between a plain member read and a literal is written
// mirrored (`p.w <= 40` to `40 >= p.w`), so a file whose comparisons read properties still gets
// a text-canary edit that transforms keep. The claim is that behaviour is unchanged: the member
// side may run a getter or Symbol.toPrimitive, the literal side runs nothing, so every effect
// happens once and in the same order, and every result is the same.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { textCanaryText } from "../../../../src/lang/js/text-canary.ts";

const ROOT = dirname(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))));
const edit = (src: string, wrap = false) =>
  textCanaryText("src/a.js", src, [{ line: 1, endLine: 1 }], { wrap })?.text ?? null;

describe("which comparisons are mirrored", () => {
  it.each([
    ["p.w <= 40;", "40 >= p.w;"],
    ['p.c !== "XX";', '"XX" !== p.c;'],
    ["this.max > 3;", "3 < this.max;"],
    ["a.b.c === null;", "null === a.b.c;"],
    ["-1 < p.w;", "p.w > -1;"],
  ])("%s becomes %s", (from, to) => {
    expect(edit(from)).toBe(to);
  });

  it.each([
    "p.w <= n;", // the other side is no literal: it may be a global with a getter
    "p.w <= q.w;", // two sides that may run code: their order would change
    "p.f().w <= 1;", // a call in the chain
    "p[k] <= 1;", // computed
    "p?.w <= 1;", // optional link
    "p.w <= 1n;", // a BigInt literal is not on the list
  ])("%s is left as it is", (src) => {
    expect(edit(src)).toBe(src);
  });
});

/** What a comparison does: its result, and how often and in which order the member side ran code. */
function observe(source: string, value: () => unknown) {
  const log: string[] = [];
  const p = {
    get w() {
      log.push("get");
      return value();
    },
  };
  const result = new Function("p", `return ${source.replace(/;$/, "")};`)(p) as boolean;
  return { result, log: log.join(",") };
}

describe("a mirrored comparison behaves the same (PE-52 behaviour claim)", () => {
  const counted = (v: unknown) => {
    const calls: string[] = [];
    return {
      calls,
      obj: {
        [Symbol.toPrimitive](hint: string) {
          calls.push(`toPrimitive:${hint}`);
          return v;
        },
      },
    };
  };
  const values: Array<[string, () => unknown]> = [
    ["a number", () => 40],
    ["a smaller number", () => 39],
    ["NaN", () => Number.NaN],
    ["null", () => null],
    ["undefined", () => undefined],
    ["a numeric string", () => "40"],
    ["a BigInt", () => 40n],
    ["a larger BigInt", () => 41n],
    ["an object", () => ({})],
  ];
  for (const op of ["<", "<=", ">", ">=", "==", "!=", "===", "!=="]) {
    for (const literal of ["40", '"40"', "null"]) {
      const original = `p.w ${op} ${literal};`;
      const mirrored = edit(original);
      it(`${original} → ${mirrored}: same result and the getter runs once`, () => {
        expect(mirrored).not.toBe(original);
        for (const [, value] of values) {
          const a = observe(original, value);
          const b = observe(mirrored as string, value);
          expect(b).toEqual(a);
          expect(a.log).toBe("get");
        }
      });
      it(`${original}: Symbol.toPrimitive runs the same times with the same hint`, () => {
        for (const v of [40, "40", Number.NaN, 40n]) {
          const one = counted(v);
          const two = counted(v);
          const a = observe(original, () => one.obj);
          const b = observe(mirrored as string, () => two.obj);
          expect(b.result).toBe(a.result);
          expect(two.calls).toEqual(one.calls);
        }
      });
    }
  }
});

describe("TypeScript narrows on the mirrored form too", () => {
  it('strict tsc accepts narrowing by `"a" === x.kind` and `null !== x.next` (TS 5.9 and 7)', () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-ts-"));
    try {
      const original = [
        'type A = { kind: "a"; a: number } | { kind: "b"; b: string };',
        "type N = { next: N | null; v: number };",
        'export function f(x: A): number { return x.kind === "a" ? x.a : x.b.length; }',
        "export function g(x: N): number { return x.next !== null ? x.next.v : 0; }",
        "export function h(x: { v?: number }): number { if (x.v !== undefined) { return x.v; } return 0; }",
      ].join("\n");
      const mirrored = edit(original.split("\n")[2] as string);
      expect(mirrored).toContain('"a" === x.kind');
      const files = {
        "orig.ts": original,
        "mirror.ts": original
          .replace('x.kind === "a"', '"a" === x.kind')
          .replace("x.next !== null", "null !== x.next")
          .replace("x.v !== undefined", "undefined !== x.v"),
      };
      for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(dir, name), `${text}\n`);
      }
      // TS 5.9 is the version most repos pin today; 7 is the repo's own.
      for (const tsc of [
        join(ROOT, "node_modules", "typescript59", "bin", "tsc"),
        join(ROOT, "node_modules", "typescript", "bin", "tsc"),
      ]) {
        execFileSync(
          process.execPath,
          [
            tsc,
            "--strict",
            "--noEmit",
            "--target",
            "es2022",
            ...Object.keys(files).map((n) => join(dir, n)),
          ],
          // Outside the repository, so no tsconfig.json is in the way (TS 7 refuses files then).
          { stdio: "pipe", cwd: dir },
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
