/**
 * R-WD8 backstop (TC-SCR-031): every changed line of base-source origin is mutated, free of
 * candidates in a planned file, left out by the sampling cap, or named by a finding; otherwise
 * the verdict cannot be pass. Its input is the raw-diff `origin`, never a head role.
 */
import { describe, expect, it } from "vitest";
import { backstopFindings } from "../../../src/core/backstop.ts";
import type { ScopeResult, TamperFinding } from "../../../src/core/types.ts";
import type { ChangePlan } from "../../../src/mutate/change.ts";

function scope(over: Partial<ScopeResult> = {}): ScopeResult {
  return {
    files: [],
    skipped: [],
    deleted: [],
    findings: [],
    capExceeded: null,
    unmeasurable: [],
    origin: { lines: [{ path: "src/limit.test.ts", lines: [2, 5] }], strays: [] },
    ...over,
  };
}

function change(
  mutants: Array<{ file: string; line: number }>,
  files: string[] = [],
  unsampled: Array<[string, number[]]> = [],
): ChangePlan {
  return {
    plan: {
      mutants,
      reserve: [],
      unsampledLines: new Map(unsampled),
    },
    parseErrors: [],
    files: files.map((path) => ({ path, reason: null })),
  } as unknown as ChangePlan;
}

const finding = (file: string): TamperFinding => ({
  rule: "T08",
  severity: "error",
  file,
  line: 0,
  baseLine: null,
  message: "named",
  evidence: "",
  fix: "",
});

describe("R-WD8 backstop (TC-SCR-031)", () => {
  it("lines nothing measured or named make a T08.unmeasurable error naming the file and the lines", () => {
    const out = backstopFindings(scope(), change([]), []);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      rule: "T08.unmeasurable",
      severity: "error",
      file: "src/limit.test.ts",
    });
    expect(out[0]?.message).toContain("2, 5");
  });

  it("one trivial scored line does not cover the others", () => {
    const out = backstopFindings(scope(), change([{ file: "src/limit.test.ts", line: 2 }]), []);
    expect(out).toHaveLength(1);
    expect(out[0]?.message).toContain("changed lines 5 of");
  });

  it("accounted lines: mutated, in a planned file, left out by the cap, or named", () => {
    const mutated = change([
      { file: "src/limit.test.ts", line: 2 },
      { file: "src/limit.test.ts", line: 5 },
    ]);
    expect(backstopFindings(scope(), mutated, [])).toEqual([]);
    expect(backstopFindings(scope(), change([], ["src/limit.test.ts"]), [])).toEqual([]);
    const capped = change(
      [{ file: "src/limit.test.ts", line: 2 }],
      [],
      [["src/limit.test.ts", [5]]],
    );
    expect(backstopFindings(scope(), capped, [])).toEqual([]);
    expect(backstopFindings(scope(), change([]), [finding("src/limit.test.ts")])).toEqual([]);
    expect(backstopFindings(scope(), null, [finding("src/limit.test.ts")])).toEqual([]);
  });

  it("a warn on the file does not cover its lines; an error elsewhere does not either (M3)", () => {
    const warn = { ...finding("src/limit.test.ts"), severity: "warn" as const };
    expect(backstopFindings(scope(), change([]), [warn])).toHaveLength(1);
    expect(backstopFindings(scope(), change([]), [finding("src/other.ts")])).toHaveLength(1);
  });

  it("M1: a changed file source imports must be planned or named by an error", () => {
    const imports = [{ path: "dist/clamp.ts", from: "src/limit.ts" }];
    const open = scope({ origin: { lines: [], strays: [], imports } });
    const out = backstopFindings(open, change([]), []);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ rule: "T08.unmeasurable", file: "dist/clamp.ts" });
    expect(out[0]?.message).toContain("src/limit.ts");
    expect(backstopFindings(open, change([], ["dist/clamp.ts"]), [])).toEqual([]);
    expect(backstopFindings(open, change([]), [finding("dist/clamp.ts")])).toEqual([]);
  });

  it("a lost declaration that reappears in an unmeasured file is an error; in source it is not", () => {
    const strays = [{ name: "total", from: "app/billing.py", at: "app/rules.txt" }];
    const out = backstopFindings(scope({ origin: { lines: [], strays } }), change([]), []);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ file: "app/rules.txt", severity: "error" });
    const measured = scope({
      origin: { lines: [], strays: [{ name: "total", from: "app/billing.py", at: "app/b.py" }] },
      files: [
        {
          path: "app/b.py",
          oldPath: null,
          role: "source",
          language: "py",
          changedLines: 1,
          lines: [1],
          mutable: true,
        },
      ],
    });
    expect(backstopFindings(measured, change([]), [])).toEqual([]);
  });
});

describe("PS-27: no plan because the run already ended in an error", () => {
  const withImport = scope({
    origin: {
      lines: [{ path: "pkg/a.py", lines: [2, 3] }],
      imports: [{ path: "pkg/b.py", from: "pkg/a.py" }],
      strays: [],
    },
  });

  it("skips the line and import refusals: an ordinary edit is not called a move", () => {
    expect(backstopFindings(withImport, null, [], true)).toEqual([]);
  });

  it("with no plan and no error the backstop still refuses, lines and import alike", () => {
    const out = backstopFindings(withImport, null, [], false);
    expect(out.map((f) => `${f.rule} ${f.file}:${f.line}`)).toEqual([
      "T08.unmeasurable pkg/a.py:2",
      "T08.unmeasurable pkg/b.py:0",
    ]);
  });

  it("a plan that exists still counts, error or not: the error alone never silences it", () => {
    expect(backstopFindings(withImport, change([]), [], true)).toHaveLength(2);
  });

  it("strays still fire with no plan and an error, since they don't depend on planning", () => {
    const strayed = scope({
      origin: {
        lines: [],
        strays: [{ name: "charge", from: "src/billing.ts", at: "scripts/billing.ts" }],
      },
    });
    expect(backstopFindings(strayed, null, [], true)).toHaveLength(1);
  });
});
