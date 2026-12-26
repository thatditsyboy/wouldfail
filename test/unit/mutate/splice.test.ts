// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are JS sources under test, so they hold template syntax as data
// MUT: byte-exact splices and display text (06a TC-MUT-054, TC-MUT-069, N-W40-3 and
// TC-DIF-014b in-memory parts; 02 A3, 02 §3.1 invariant 7, W-40).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { lineIndex } from "../../../src/core/lines.ts";
import { applyPatch } from "../../../src/core/mutant-types.ts";
import { lineTextFor, printableText } from "../../../src/mutate/line-text.ts";
import { changeOf } from "../../harness/mutants.ts";

/** Property-test runs: FAST_CHECK_RUNS overrides the default (the nightly job sets 10,000). */
const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function plan(bytes: Buffer, path = "src/a.ts") {
  return changeOf({ files: { [path]: bytes }, config: { maxMutants: 1000, maxMutantsPerLine: 8 } })
    .plan;
}

/** The mutated bytes differ from the original only inside the patch. */
function expectConfined(bytes: Buffer, patch: { start: number; end: number; text: string }) {
  const out = applyPatch(bytes, patch);
  const text = Buffer.from(patch.text, "utf8");
  expect(out.subarray(0, patch.start).equals(bytes.subarray(0, patch.start))).toBe(true);
  expect(out.subarray(patch.start + text.length).equals(bytes.subarray(patch.end))).toBe(true);
  expect(out.equals(bytes)).toBe(false);
}

describe("splices", () => {
  it("N-W40-3 / TC-DIF-014b CRLF + BOM: offsets select the original; CRLF and BOM kept", () => {
    const src =
      'export function f(a: number, b: number) {\r\n  const s = "héllo";\r\n  if (a <= b) return 1;\r\n  return a * 2;\r\n}\r\n';
    const bytes = Buffer.concat([BOM, Buffer.from(src, "utf8")]);
    const p = plan(bytes);
    expect(p.mutants.length).toBeGreaterThan(3);
    for (const m of p.mutants) {
      const original = bytes.subarray(m.patch.start, m.patch.end).toString("utf8");
      expect(original.replace(/\s*\r?\n\s*/g, " ")).toBe(m.original);
      expectConfined(bytes, m.patch);
      const out = applyPatch(bytes, m.patch);
      expect(out.subarray(0, 3).equals(BOM)).toBe(true);
      const untouched = out.toString("utf8").split("\n").slice(0, -1);
      expect(untouched.every((line) => line.endsWith("\r"))).toBe(true);
      expect(m.lineText.original).not.toContain("\r");
      expect(m.lineText.mutated).not.toContain("\r");
    }
    const le = p.mutants.find((m) => m.operator === "boundary");
    // Columns count from after the BOM.
    expect([le?.line, le?.column]).toEqual([3, 9]);
  });

  it("TC-MUT-069 mutated bytes differ only in the span (property, incl. CRLF and BOM)", () => {
    const stmt = fc.constantFrom(
      "if (a < b) g(a);",
      'const s = "é" + `x${a + 1}`;',
      "return a >= b ? a * 2 : b - 1;",
      "x = a && b || c;",
      "h(true, 3);",
      "n += 1;",
    );
    fc.assert(
      fc.property(
        fc.array(stmt, { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        fc.boolean(),
        (body, crlf, bom) => {
          const eol = crlf ? "\r\n" : "\n";
          const src = `export function f(a, b, c, x, n) {${eol}${body.map((s) => `  ${s}`).join(eol)}${eol}}${eol}`;
          const bytes = Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(src, "utf8")]);
          for (const m of plan(bytes, "src/a.js").mutants) {
            expectConfined(bytes, m.patch);
          }
        },
      ),
      { numRuns: runs(60) },
    );
  });
});

describe("display text", () => {
  it("TC-MUT-054 snippet caps: original/replacement ≤160, lineText ≤3 lines × 160", () => {
    const longLine = `export function f(a, b) {\n  return g(${"x, ".repeat(130)}a < b);\n}\n`;
    const [m] = plan(Buffer.from(longLine), "src/a.js").mutants.filter(
      (x) => x.operator === "boundary",
    );
    expect(m?.lineText.original.length).toBeLessThanOrEqual(160);
    expect(m?.lineText.original).toContain("a < b");
    expect(m?.lineText.mutated).toContain("a <= b");
    expect(m?.lineText.original.startsWith("…")).toBe(true);
    const five =
      "export function f(a, b, c, d, e) {\n  if (a &&\n    b &&\n    c &&\n    d &&\n    e) g();\n}\n";
    const negate = plan(Buffer.from(five), "src/a.js").mutants.find((x) => x.operator === "negate");
    expect(negate?.lineText.original.split("\n")).toHaveLength(3);
    expect(negate?.original).toBe("a && b && c && d && e");
    const wide = `export function f(a) {\n  return a === "${"y".repeat(300)}";\n}\n`;
    for (const x of plan(Buffer.from(wide), "src/a.js").mutants) {
      expect(x.original.length).toBeLessThanOrEqual(160);
      expect(x.replacement.length).toBeLessThanOrEqual(160);
      for (const line of x.lineText.original.split("\n")) {
        expect(line.length).toBeLessThanOrEqual(160);
      }
    }
  });

  it("no C0/C1 control except the line breaks in lineText (02 §3.1 invariant 7)", () => {
    expect(printableText("a\tb\u001b[31m\u0085‮")).toBe("a b\\x1b[31m\\x85\\u{202e}");
    const index = lineIndex("const s = 1;\tif (a\u001b < b) {}\n");
    const text = lineTextFor(index, 18, 19, "<=");
    const controls = [...text.original].filter((c) => {
      const code = c.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f);
    });
    expect(controls).toEqual([]);
  });
});
