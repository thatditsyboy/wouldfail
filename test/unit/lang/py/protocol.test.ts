import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../../src/core/errors.ts";
import { parseEnvelope } from "../../../../src/lang/py/json-shape.ts";
import {
  parseImports,
  parseMutants,
  parseValidate,
  parseVersion,
} from "../../../../src/lang/py/protocol.ts";
import { parseTestblocks } from "../../../../src/lang/py/testblocks.ts";

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

const MUTANT = {
  operator: "boundary",
  start: 4,
  end: 6,
  original: "<=",
  replacement: "<",
  originalBytes: Buffer.from("<=").toString("base64"),
  replacementBytes: Buffer.from("<").toString("base64"),
  line: 1,
  column: 5,
  endLine: 1,
  endColumn: 7,
  anchor: { line: 1, endLine: 1 },
  site: { line: 1, endLine: 1 },
  function: "f",
  anchorText: "a <= b",
  status: null,
  statusReason: null,
  duplicateOf: null,
};

function rejects(fn: () => unknown, code = "WF-E401"): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(WouldfailError);
    expect((error as WouldfailError).code).toBe(code);
    return;
  }
  throw new Error("expected a WouldfailError");
}

describe("helper protocol", () => {
  it("parses a mutants answer and maps pre-statuses", () => {
    const answer = {
      ok: true,
      skipped: null,
      encoding: "utf-8",
      bom: false,
      dropped: 0,
      executable: true,
      mutants: [
        MUTANT,
        { ...MUTANT, status: "equivalent", statusReason: "pattern:clamp" },
        { ...MUTANT, status: "invalid", statusReason: "syntax", duplicateOf: 0 },
      ],
    };
    const result = parseMutants(json(answer), 10);
    if (result.skipped !== null) {
      throw new Error("unexpected skip");
    }
    expect(result.mutants.map((m) => m.pre)).toEqual([
      null,
      { status: "equivalent", reason: "pattern:clamp" },
      { status: "invalid", reason: "syntax" },
    ]);
    expect(result.mutants[2]?.duplicateOf).toBe(0);
  });

  it("parses a skipped file", () => {
    const result = parseMutants(
      json({ ok: true, skipped: "encoding", detail: "x", mutants: [] }),
      1,
    );
    expect(result).toEqual({ skipped: "encoding", detail: "x" });
  });

  it("refuses malformed answers instead of guessing (WF-E401)", () => {
    const base = {
      ok: true,
      skipped: null,
      encoding: "utf-8",
      bom: false,
      dropped: 0,
      executable: true,
    };
    const cases: unknown[] = [
      { ...base, mutants: [{ ...MUTANT, operator: "nope" }] },
      { ...base, mutants: [{ ...MUTANT, end: 99 }] },
      { ...base, mutants: [{ ...MUTANT, start: 7, end: 6 }] },
      { ...base, mutants: [{ ...MUTANT, start: -1 }] },
      { ...base, mutants: [{ ...MUTANT, status: "killed", statusReason: null }] },
      { ...base, mutants: [{ ...MUTANT, duplicateOf: 0 }] },
      { ...base, mutants: [{ ...MUTANT, anchor: { line: 2, endLine: 1 } }] },
      { ...base, mutants: [{ ...MUTANT, original: 3 }] },
      { ...base, mutants: [{ ...MUTANT, replacementBytes: "not base64!" }] },
      { ...base, mutants: [{ ...MUTANT, originalBytes: "abc" }] },
      // Review m6: the clamp rule only marks boundary mutants.
      {
        ...base,
        mutants: [
          { ...MUTANT, operator: "constant", status: "equivalent", statusReason: "pattern:clamp" },
        ],
      },
      { ...base, mutants: "x" },
      { ...base, bom: "no", mutants: [] },
      { ok: true, skipped: "weird", detail: "", mutants: [] },
      [1, 2],
    ];
    for (const value of cases) {
      rejects(() => parseMutants(json(value), 10));
    }
    rejects(() => parseMutants(Buffer.from("not json"), 10));
  });

  it("turns a helper error into WF-E401 with its code", () => {
    const stdout = json({ ok: false, error: { code: "bad-request", message: "field x" } });
    expect(() => parseEnvelope(stdout, "mutants")).toThrow(
      /refused `mutants`: bad-request: field x/,
    );
  });

  it("parses validate, imports, testblocks and version", () => {
    const validate = json({
      ok: true,
      skipped: null,
      results: [
        { status: null, statusReason: null },
        { status: "equivalent", statusReason: "bytecode-identical" },
      ],
    });
    expect(parseValidate(validate, 2)).toEqual([
      null,
      { status: "equivalent", reason: "bytecode-identical" },
    ]);
    rejects(() => parseValidate(validate, 3));
    expect(parseValidate(json({ ok: true, skipped: "parse-error", results: [] }), 1)).toBe(
      "parse-error",
    );

    const imports = parseImports(
      json({ ok: true, candidates: { "a.py": ["t/test_a.py"], __proto__: [] }, unparsed: [] }),
      ["a.py"],
    );
    expect(imports.candidates.get("a.py")).toEqual(["t/test_a.py"]);
    rejects(() => parseImports(json({ ok: true, candidates: {}, unparsed: [] }), ["a.py"]));

    const entity = {
      id: "T::test_x",
      name: "test_x",
      class: "T",
      line: 2,
      startLine: 1,
      endLine: 3,
      start: 0,
      end: 40,
      async: false,
      markers: [{ name: "skip", line: 1, text: "pytest.mark.skip", source: "decorator" }],
      parametrize: [{ line: 1, argnames: ["a"], cases: null, ids: null }],
      assertions: [{ line: 3, kind: "assert", text: "assert x", trivial: false }],
      assertCount: 1,
      mocks: [{ line: 2, kind: "patch", target: "a.b" }],
      fixtures: ["tmp_path"],
      bodyHash: "ab",
    };
    const blocks = parseTestblocks(json({ ok: true, skipped: null, tests: [entity] }));
    expect(blocks.skipped === null && blocks.tests[0]?.className).toBe("T");
    rejects(() =>
      parseTestblocks(
        json({
          ok: true,
          skipped: null,
          tests: [{ ...entity, markers: [{ ...entity.markers[0], source: "x" }] }],
        }),
      ),
    );
    expect(
      parseTestblocks(json({ ok: true, skipped: "binary", detail: "NUL", tests: [] })),
    ).toEqual({
      skipped: "binary",
      detail: "NUL",
    });

    expect(
      parseVersion(json({ ok: true, protocol: 1, python: [3, 12, 1], commands: ["mutants"] })),
    ).toEqual({
      protocol: 1,
      python: [3, 12, 1],
      commands: ["mutants"],
    });
    rejects(() => parseVersion(json({ ok: true, protocol: 1, python: [3], commands: [] })));
  });
});
