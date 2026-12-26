import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { parseJs } from "../../../src/lang/js/parse.ts";
import {
  analyzeForProbes,
  instrumentFile,
  loadMarker,
  probeHeader,
  statementCanary,
  textOffsetOf,
  withLoadMarker,
} from "../../../src/lang/js/probe.ts";

const names = { global: "_GLOBAL123", hitsEnv: "_HITS4567" };

function instrument(path: string, source: string, needles: string[]): string {
  const bytes = Buffer.from(source);
  const offsets = needles.map((n) => source.indexOf(n));
  const analysis = analyzeForProbes(path, bytes, offsets);
  if (analysis === null) {
    throw new Error("did not parse");
  }
  const sites = new Map<number, number>();
  analysis.sites.forEach((site, i) => {
    if (site !== null && !sites.has(site)) {
      sites.set(site, i + 1);
    }
  });
  return instrumentFile(bytes, { path, headerAt: analysis.headerAt, sites }, names).toString();
}

describe("probe instrumentation (TC-SEL-009, TC-SEL-029)", () => {
  it("keeps every line number, the shebang and the directive prologue first, and parses", () => {
    const source = [
      "#!/usr/bin/env node",
      '"use strict";',
      "export function f(a: number, b: number): number {",
      "  if (a > b) {",
      "    return a - b;",
      "  }",
      "  return a + b;",
      "}",
      "",
    ].join("\n");
    const out = instrument("src/f.ts", source, ["a > b", "a - b", "a + b"]);
    expect(out.split("\n").length).toBe(source.split("\n").length);
    expect(out.startsWith('#!/usr/bin/env node\n"use strict";;(function(g:any)')).toBe(true);
    expect(parseJs("src/f.ts", out).kind).toBe("ok");
    const lines = out.split("\n");
    expect(lines[3]).toMatch(/^ {2};\(globalThis as any\)\["_GLOBAL123"\]\(1\);if \(a > b\)/);
    expect(lines[4]).toMatch(/^ {4};\(globalThis as any\)\["_GLOBAL123"\]\(2\);return a - b;/);
    expect(lines[6]).toMatch(/\(3\);return a \+ b;/);
  });

  it("puts sites on the nearest statement in a statement list (not an if consequent)", () => {
    const source =
      "function g(x) {\n  if (x) return x > 1;\n  switch (x) { case 1: x++; break; }\n}\n";
    const out = instrument("src/g.js", source, ["x > 1", "x++"]);
    expect(out).toContain(';globalThis["_GLOBAL123"](1);if (x) return x > 1;');
    expect(out).toContain('case 1: ;globalThis["_GLOBAL123"](2);x++;');
    expect(parseJs("src/g.js", out).kind).toBe("ok");
  });

  it("the header reaches node built-ins only through globalThis.process (SP4)", () => {
    for (const path of ["a.ts", "a.js"]) {
      for (const code of [probeHeader(path, names), loadMarker(path, "_M")]) {
        const ast = parse(code, { plugins: path.endsWith(".ts") ? ["typescript"] : [] });
        const bare: string[] = [];
        const visit = (node: unknown, parent: unknown, key: string) => {
          if (node === null || typeof node !== "object") {
            return;
          }
          const n = node as { type?: string; name?: string };
          if (n.type === "Identifier" && n.name === "process") {
            const p = parent as { type?: string; computed?: boolean };
            if (!(p.type === "MemberExpression" && key === "property" && p.computed !== true)) {
              bare.push("process");
            }
          }
          for (const [k, v] of Object.entries(node)) {
            if (Array.isArray(v)) {
              for (const item of v) {
                visit(item, node, k);
              }
            } else {
              visit(v, node, k);
            }
          }
        };
        visit(ast, null, "");
        expect(bare).toEqual([]);
        expect(code).toContain("process.getBuiltinModule");
        expect(code).not.toContain("\n");
        expect(code.toLowerCase()).not.toContain("wouldfail");
      }
    }
  });

  it("keeps the BOM and CRLF, and maps byte offsets after the BOM", () => {
    const source = "﻿export const a = 1;\r\nexport function f(x) {\r\n  return x > 1;\r\n}\r\n";
    const bytes = Buffer.from(source);
    const offset = bytes.indexOf("x > 1");
    expect(textOffsetOf(bytes, offset)).toBe(source.indexOf("x > 1") - 1);
    const analysis = analyzeForProbes("a.js", bytes, [textOffsetOf(bytes, offset)]);
    const out = withLoadMarker(bytes, "a.js", analysis?.headerAt ?? 0, "_M");
    expect(out.subarray(0, 3).toString("hex")).toBe("efbbbf");
    expect(out.toString().split("\r\n").length).toBe(source.split("\r\n").length);
  });

  it("the statement canary is a null edit that still parses", () => {
    const source = "export function f(qty, limit) {\n  return qty <= limit;\n}\n";
    const bytes = Buffer.from(source);
    const site = source.indexOf("return");
    const out = statementCanary(bytes, site).toString();
    expect(out).toContain("void 0;return qty");
    expect(parseJs("a.js", out).kind).toBe("ok");
  });

  it("an empty file or a file ending in a line comment gets the header on a new last line", () => {
    const bytes = Buffer.from("// only a comment");
    const analysis = analyzeForProbes("a.js", bytes, []);
    const out = withLoadMarker(bytes, "a.js", analysis?.headerAt ?? 0, "_M").toString();
    expect(out.startsWith("// only a comment\n;(function(g)")).toBe(true);
    expect(analyzeForProbes("a.js", Buffer.from("const = ;"), [])).toBeNull();
  });
});
