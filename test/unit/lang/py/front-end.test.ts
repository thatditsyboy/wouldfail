import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../../src/core/errors.ts";
import type { FsPort } from "../../../../src/core/ports.ts";
import { decodePython } from "../../../../src/lang/py/decode.ts";
import { pythonDirectives } from "../../../../src/lang/py/directives.ts";
import {
  type HelperPort,
  PythonGenerator,
  siteKey,
  VALIDATE_BATCH,
} from "../../../../src/lang/py/generate.ts";
import type { PyMutant, PyMutantsResult } from "../../../../src/lang/py/protocol.ts";
import { planMutants } from "../../../../src/mutate/plan.ts";

describe("decodePython (N-W40-4)", () => {
  it("maps UTF-8 byte offsets to UTF-16 text offsets, BOM excluded", () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('x = "héllo😀"; y = a <= b\n'),
    ]);
    const s = decodePython(bytes);
    expect(s.bomBytes).toBe(3);
    expect(s.codec).toBe("utf_8");
    const at = bytes.indexOf(Buffer.from("<="));
    expect(s.text.slice(s.textOffset(at), s.textOffset(at + 2))).toBe("<=");
  });

  it("decodes a Latin-1 cookie file with one character per byte", () => {
    const bytes = Buffer.from(
      '# -*- coding: latin-1 -*-\nname = "caf\xe9"; ok = a <= b\n',
      "latin1",
    );
    const s = decodePython(bytes);
    expect(s.codec).toBe("latin_1");
    expect(s.text).toContain("café");
    const at = bytes.indexOf(Buffer.from("<="));
    expect(s.text.slice(s.textOffset(at), s.textOffset(at) + 2)).toBe("<=");
  });

  it("decodes cp1252 by its WHATWG table and a multi-byte codec by prefix", () => {
    const cp = decodePython(
      Buffer.from([...Buffer.from("# coding: cp1252\ns = '"), 0x80, ...Buffer.from("'\n")]),
    );
    expect(cp.text).toContain("€");
    const sj = Buffer.concat([
      Buffer.from("# coding: shift_jis\ns = '"),
      Buffer.from([0x82, 0xa0]),
      Buffer.from("'; t = 1\n"),
    ]);
    const d = decodePython(sj);
    const at = sj.indexOf(Buffer.from("t = 1"));
    expect(d.text.slice(d.textOffset(at), d.textOffset(at) + 5)).toBe("t = 1");
  });
});

describe("pythonDirectives (FR-82, TC-MUT-058 Python part)", () => {
  it("resolves next-line and same-line forms and ignores # inside strings", () => {
    const text = [
      "s = '# wouldfail-ignore: not a comment'",
      "# wouldfail-ignore-next-line: retries are tuned by hand",
      "",
      "# another comment",
      "x = a + 1",
      "y = b - 1  # wouldfail-ignore: logged elsewhere",
      'z = """',
      "# wouldfail-ignore: inside a docstring",
      '"""',
      "w = 1  # wouldfail-ignore",
      "v = 2  # pragma: no mutate",
    ].join("\n");
    expect(pythonDirectives(text)).toEqual([
      { line: 2, target: 5, kind: "next-line", reason: "retries are tuned by hand" },
      { line: 6, target: 6, kind: "same-line", reason: "logged elsewhere" },
      { line: 10, target: 10, kind: "same-line", reason: null },
    ]);
  });
});

const memFs = (): FsPort & { files: Map<string, Buffer> } => {
  const files = new Map<string, Buffer>();
  return {
    files,
    readFile: (p: string) => files.get(p) ?? null,
    lstat: () => null,
    realpath: (p: string) => p,
    writeFile: (p: string, d: Buffer | string) => {
      files.set(p, Buffer.from(d));
    },
    remove: () => {},
    mkdirp: () => {},
    rename: () => {},
  } as unknown as FsPort & { files: Map<string, Buffer> };
};

function mutant(
  source: Buffer,
  token: string,
  replacement: string,
  extra: Partial<PyMutant> = {},
): PyMutant {
  const start = source.indexOf(Buffer.from(token));
  return {
    operator: "boundary",
    start,
    end: start + Buffer.byteLength(token),
    original: token,
    replacement,
    originalBytes: Buffer.from(token),
    replacementBytes: Buffer.from(replacement, "latin1"),
    line: 2,
    column: 1,
    endLine: 2,
    endColumn: 1,
    anchor: { line: 2, endLine: 2 },
    site: { line: 2, endLine: 2 },
    function: "f",
    anchorText: "a <= b",
    pre: null,
    duplicateOf: null,
    ...extra,
  };
}

function fakeHelper(
  result: PyMutantsResult | Error,
  verdicts: (n: number) => unknown[] = (n) => Array(n).fill(null),
) {
  const calls: { validate: number[] } = { validate: [] };
  const helper: HelperPort = {
    mutants: () => {
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
    validate: (_path, splices) => {
      calls.validate.push(splices.length);
      return verdicts(splices.length) as ReturnType<HelperPort["validate"]>;
    },
  };
  return { helper, calls };
}

const OPTIONS = { operators: new Set(["boundary", "constant"] as const), skipCalls: [] };

describe("PythonGenerator", () => {
  const source = Buffer.from('# coding: latin-1\nname = "caf\xe9"; ok = a <= b\n', "latin1");

  it("keeps the helper's byte splice and places it in the decoded text", () => {
    const m = mutant(source, "<=", "<");
    const { helper } = fakeHelper({
      skipped: null,
      encoding: "latin-1",
      bom: false,
      dropped: 0,
      executable: true,
      mutants: [m],
    });
    const gen = new PythonGenerator({ helper, fs: memFs(), scratch: "/scratch" });
    const { text, bomBytes } = gen.decode(source);
    const found = gen.generate("pkg/a.py", text, [2], OPTIONS, source);
    expect(found.kind).toBe("ok");
    if (found.kind !== "ok") {
      return;
    }
    const c = found.candidates[0];
    expect(text.slice(c?.start, c?.end)).toBe("<=");
    expect(c?.bytes).toEqual({ start: m.start, end: m.end, replacement: Buffer.from("<") });
    expect(gen.sites.get(siteKey("pkg/a.py", m.start, m.end))).toEqual({ line: 2, endLine: 2 });
    const plan = planMutants(
      [
        {
          path: "pkg/a.py",
          text,
          bomBytes,
          candidates: found.candidates,
          directives: found.directives,
          validate: found.validate ?? (() => false),
        },
      ],
      { seed: 1, maxMutants: 10, maxMutantsPerLine: 2, equivalents: [], forced: [] },
    );
    const patch = plan.mutants[0]?.patch;
    expect(patch?.start).toBe(m.start);
    expect(patch?.bytes).toEqual(Buffer.from("<"));
  });

  it("validates lazily in batches and reports bytecode identity as equivalent", () => {
    const mutants = Array.from({ length: VALIDATE_BATCH + 3 }, (_, i) =>
      mutant(source, "<=", `< ${"#".repeat(i)}`),
    );
    const { helper, calls } = fakeHelper(
      { skipped: null, encoding: "latin-1", bom: false, dropped: 0, executable: true, mutants },
      (n) =>
        Array.from({ length: n }, (_, i) =>
          i === 0 ? { status: "equivalent", reason: "bytecode-identical" } : null,
        ),
    );
    const gen = new PythonGenerator({ helper, fs: memFs(), scratch: "/scratch" });
    const { text } = gen.decode(source);
    const found = gen.generate("pkg/a.py", text, [2], OPTIONS, source);
    if (found.kind !== "ok" || found.validate === undefined) {
      throw new Error("expected candidates");
    }
    const mutated = (i: number) => {
      const c = found.candidates[i];
      return `${text.slice(0, c?.start)}${c?.replacement}${text.slice(c?.end)}`;
    };
    expect(found.validate(mutated(0))).toBe("bytecode-identical");
    expect(found.validate(mutated(1))).toBe(true);
    expect(calls.validate).toEqual([VALIDATE_BATCH]);
    expect(found.validate(mutated(VALIDATE_BATCH + 1))).toBe("bytecode-identical");
    expect(calls.validate).toEqual([VALIDATE_BATCH, 3]);
    expect(found.validate("not a candidate")).toBe(false);
    expect(gen.validate()).toBe(false);
  });

  it("turns helper skips and helper failures into WF-E322 parse errors with their reason", () => {
    const skipped = new PythonGenerator({
      helper: fakeHelper({ skipped: "too-complex", detail: "nesting" }).helper,
      fs: memFs(),
      scratch: "/scratch",
    });
    expect(skipped.generate("a.py", "x", [1], OPTIONS, source)).toEqual({
      kind: "parse-error",
      message: "too-complex: nesting",
    });
    expect(skipped.failures.get("a.py")).toBe("too-complex");
    const crash = new WouldfailError("WF-E322", "boom", undefined, { reason: "helper-timeout" });
    const failing = new PythonGenerator({
      helper: fakeHelper(crash).helper,
      fs: memFs(),
      scratch: "/s",
    });
    expect(failing.generate("b.py", "x", [1], OPTIONS, source).kind).toBe("parse-error");
    expect(failing.failures.get("b.py")).toBe("helper-timeout");
    expect(failing.analyse("b.py", source)).toBe("helper-timeout");
    const other = new PythonGenerator({
      helper: fakeHelper(new WouldfailError("WF-E401", "bad")).helper,
      fs: memFs(),
      scratch: "/s",
    });
    expect(() => other.generate("c.py", "x", [1], OPTIONS, source)).toThrow("bad");
    expect(() => other.generate("c.py", "x", [1], OPTIONS)).toThrow(/no bytes/);
  });
});
