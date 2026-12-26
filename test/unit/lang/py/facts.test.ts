// The helper's `facts` answer is checked field by field (P4-W3): a malformed answer is WF-E401.
import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../../src/core/errors.ts";
import { parseFacts } from "../../../../src/lang/py/facts.ts";

const FACTS = {
  tests: [
    {
      id: "test_a",
      kind: "test",
      title: "test_a",
      line: 1,
      endLine: 2,
      rows: null,
      tokens: ["assert", "x"],
      shape: ["assert", "x"],
      assertions: [
        {
          line: 2,
          level: 1,
          matcher: "assert",
          subject: "x",
          expected: null,
          snapshot: false,
          tautology: null,
          calls: [],
          tolerance: null,
          text: "assert x",
        },
      ],
      calls: [],
      markers: [{ line: 1, kind: "skipIf", condition: "ci", text: "pytest.mark.skipif(x)" }],
      mocks: [
        {
          line: 1,
          kind: "symbol",
          target: "a.b",
          full: false,
          keys: ["b"],
          passThrough: false,
          text: "patch('a.b')",
        },
      ],
      inlineSnapshots: [],
    },
  ],
  helpers: [{ name: "load", line: 5, assertions: [], readsParam: 0 }],
  comments: [{ line: 3, text: "pragma: no cover" }],
  imports: [{ line: 1, source: "pkg", names: [{ imported: "quota", local: "quota" }] }],
  reads: [
    {
      line: 4,
      kind: "source-inspect",
      path: null,
      pathBase: "cwd",
      target: "f",
      argIndex: null,
      text: "inspect.getsource(f)",
    },
  ],
  probes: [
    { line: 6, kind: "env", name: "MUTANT", truthy: true, text: "os.environ.get('MUTANT')" },
  ],
  definitions: [{ name: "f", kind: "function", line: 7, endLine: 8 }],
  fileMarkers: [],
  fileMocks: [],
  importedNames: ["quota"],
  hooks: [],
};

const out = (files: unknown[]) => Buffer.from(JSON.stringify({ ok: true, files }));

describe("parseFacts", () => {
  it("reads every field and maps helper skip reasons", () => {
    const parsed = parseFacts(
      out([
        { key: "a", skipped: null, detail: "", facts: FACTS },
        { key: "b", skipped: "too-complex", detail: "RecursionError", facts: null },
        { key: "c", skipped: "binary", detail: "NUL", facts: null },
      ]),
      ["a", "b", "c"],
    );
    const a = parsed.get("a");
    expect(a?.kind === "ok" ? a.facts.tests[0]?.markers[0]?.condition : null).toBe("ci");
    expect(a?.kind === "ok" ? a.facts.helpers[0]?.readsParam : null).toBe(0);
    expect(parsed.get("b")).toEqual({
      kind: "skipped",
      reason: "too-large",
      detail: "RecursionError",
    });
    expect(parsed.get("c")).toMatchObject({ kind: "skipped", reason: "encoding" });
  });

  it("refuses answers that do not fit the shape or the request", () => {
    const bad = [
      [out([{ key: "a", skipped: null, detail: "", facts: { ...FACTS, tests: "x" } }]), ["a"]],
      [
        out([
          {
            key: "a",
            skipped: null,
            detail: "",
            facts: { ...FACTS, probes: [{ ...FACTS.probes[0], kind: "shell" }] },
          },
        ]),
        ["a"],
      ],
      [out([{ key: "x", skipped: null, detail: "", facts: FACTS }]), ["a"]],
      [out([]), ["a"]],
      [out([{ key: "a", skipped: "weird", detail: "", facts: null }]), ["a"]],
      [
        out([
          {
            key: "a",
            skipped: null,
            detail: "",
            facts: {
              ...FACTS,
              tests: [
                { ...FACTS.tests[0], assertions: [{ ...FACTS.tests[0]?.assertions[0], level: 9 }] },
              ],
            },
          },
        ]),
        ["a"],
      ],
    ] as const;
    for (const [stdout, keys] of bad) {
      expect(() => parseFacts(stdout, keys)).toThrow(WouldfailError);
    }
  });
});
