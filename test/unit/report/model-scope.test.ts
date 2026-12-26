import { afterEach, describe, expect, it } from "vitest";
import type { MutantStatus } from "../../../src/core/mutant-types.ts";
import { reportSchemaText } from "../../../src/core/report-schema.ts";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import type { ScopeFinding } from "../../../src/core/types.ts";
import {
  type BuiltReport,
  buildReport,
  type ReportInput,
  renderJson,
} from "../../../src/report/index.ts";
import {
  checkReport,
  measured,
  outcome,
  planOf,
  REPORT_SCHEMA,
  reportInput,
  scopeOfFiles,
  sourceFile,
} from "../../harness/report.ts";

const built: ReportV1[] = [];
function build(input: ReportInput): BuiltReport {
  const result = buildReport(input);
  built.push(result.report);
  return result;
}
afterEach(() => {
  for (const report of built.splice(0)) {
    expect(checkReport(report)).toEqual([]);
  }
});

const many = (status: MutantStatus, n: number): MutantStatus[] => Array(n).fill(status);
const t08 = (over: Partial<ScopeFinding> = {}): ScopeFinding => ({
  rule: "T08",
  severity: "error",
  file: ".gitattributes",
  path: "src/a.ts",
  line: 0,
  span: "file",
  message: "this change marks src/a.ts as binary (-diff) in .gitattributes",
  ...over,
});

describe("scope verdict wiring (TC-SCP-042, TC-SCP-046 at model level, OQ-01, OQ-02, OQ-24, m7)", () => {
  it("(A) WF-E318 stops after scope: no mutants, notRunReason cannot-measure, both modes E=3", () => {
    const files = Array.from({ length: 200 }, (_, i) =>
      sourceFile(`src/f${String(i + 1).padStart(3, "0")}.ts`),
    );
    const scope = scopeOfFiles(files, {
      skipped: [{ path: "src/f201.ts", reason: "cap" }],
      capExceeded: { sourceFiles: 201, limit: 200 },
    });
    for (const mode of ["gate", "observe"] as const) {
      const input = reportInput({ scope });
      const { report, exitCode } = build({ ...input, settings: { ...input.settings, mode } });
      expect(exitCode).toBe(3);
      expect(report.summary).toMatchObject({ verdict: "error", exitCode: 3 });
      expect(report.summary.error).toMatchObject({
        code: "WF-E318",
        class: "repo",
        causes: ["WF-E318"],
      });
      expect(report.mutants).toEqual([]);
      expect(report.run.notRunReason).toBe("cannot-measure");
      expect(report.skipped).toContainEqual({ path: "src/f201.ts", reason: "cap" });
      expect(report.files).toHaveLength(200);
    }
  });

  it("(A) WF-E319: the scope T08 error is in tamper[] once, file-wide, and counted", () => {
    const finding = t08({
      file: "src/a.ts",
      path: "src/a.ts",
      message: "this change makes src/a.ts binary (a NUL byte)",
    });
    const scope = scopeOfFiles([], {
      skipped: [{ path: "src/a.ts", reason: "binary" }],
      findings: [finding],
      unmeasurable: [{ path: "src/a.ts", code: "WF-E319" }],
    });
    const { report } = build(reportInput({ scope }));
    expect(report.summary.error?.code).toBe("WF-E319");
    expect(report.tamper).toEqual([
      expect.objectContaining({
        rule: "T08",
        severity: "error",
        file: "src/a.ts",
        line: 0,
        span: "file",
      }),
    ]);
    expect(report.summary.tamper.errors).toBe(1);
    // Phase 5 merging the same finding never lists it twice.
    const merged = build(
      reportInput({
        scope,
        tamper: [
          {
            rule: "T08",
            severity: "error",
            file: "src/a.ts",
            line: 0,
            baseLine: null,
            message: finding.message,
            evidence: "x",
            fix: "y",
          },
        ],
      }),
    );
    expect(merged.report.tamper).toHaveLength(1);
    const engine = build(reportInput({ scope, tamperIncludesScopeFindings: true }));
    expect(engine.report.tamper).toEqual([]);
  });

  it("(B) m7: a scope T08 error fails a 100% run (TC-SCR-014 ph3): E=1 gate, E=0 observe with FAIL", () => {
    const input = measured({ "src/a.ts": many("killed", 6) });
    const scope = { ...input.scope, findings: [t08()] };
    const gate = build({ ...input, scope });
    expect(gate.report.summary).toMatchObject({
      scoreVerdict: "pass",
      tamperVerdict: "fail",
      verdict: "fail",
      error: null,
    });
    expect(gate.exitCode).toBe(1);
    const observe = build({ ...input, scope, settings: { ...input.settings, mode: "observe" } });
    expect(observe.report.summary.verdict).toBe("fail");
    expect(observe.exitCode).toBe(0);
  });

  it("(C) TC-SCR-015 ph3: a test-only change with a scope T08 warn is warn, E=0; --fail-on warn gives E=1", () => {
    const warn = t08({
      severity: "warn",
      file: "src/gen.ts",
      path: "src/gen.ts",
      line: 1,
      span: "line",
      message:
        "this change adds src/gen.ts under a source directory, but it is excluded as generated",
    });
    const input = reportInput({
      scope: scopeOfFiles([], {
        skipped: [{ path: "src/gen.ts", reason: "generated" }],
        findings: [warn],
      }),
      generation: { plan: planOf([]), parseErrors: [], files: [] },
      execution: {
        outcomes: new Map(),
        canaries: { count: 0, passed: 0 },
        anomalies: 0,
        noCoveringTests: [],
      },
    });
    const { report, exitCode } = build(input);
    expect(report.summary).toMatchObject({ scored: 0, tamperVerdict: "warn", verdict: "warn" });
    expect(exitCode).toBe(0);
    expect(build({ ...input, settings: { ...input.settings, failOn: "warn" } }).exitCode).toBe(1);
  });

  it("(D) WF-E318 and WF-E319 together: code E319, causes [E319, E318], both visible", () => {
    const scope = scopeOfFiles([], {
      skipped: [
        { path: "src/a.ts", reason: "binary" },
        { path: "src/z.ts", reason: "cap" },
      ],
      findings: [t08({ file: "src/a.ts" })],
      capExceeded: { sourceFiles: 201, limit: 200 },
      unmeasurable: [{ path: "src/a.ts", code: "WF-E319" }],
    });
    const { report } = build(reportInput({ scope }));
    expect(report.summary.error).toMatchObject({ code: "WF-E319", causes: ["WF-E319", "WF-E318"] });
    expect(report.summary.error?.details.map((d) => d.code)).toEqual(["WF-E319", "WF-E318"]);
  });

  it("the WF-E318 fix line follows the context (Phase 1 review n1)", () => {
    const scope = scopeOfFiles([], { capExceeded: { sourceFiles: 205, limit: 200 } });
    const hint = (context: "cli" | "hook" | "action") =>
      build(reportInput({ scope, context })).report.summary.error?.hint ?? "";
    expect(hint("cli")).toContain("--include");
    expect(hint("hook")).not.toContain("--");
    expect(hint("action")).not.toContain("--");
  });
});

describe("determinism and paths (TC-DET-007, OQ-06, R13)", () => {
  it("TC-MUT-082 / Q11: the committed schema is the generated one", () => {
    expect(JSON.parse(reportSchemaText())).toEqual(REPORT_SCHEMA);
  });

  it("byte-identical JSON for the same input; key order is the schema's", () => {
    const input = measured({ "src/b.ts": ["killed", "survived"], "src/a.ts": ["uncovered"] });
    const a = renderJson(build(input).report);
    expect(renderJson(build(input).report)).toBe(a);
    const keysMatch = (value: unknown, schema: Record<string, unknown>, at: string): void => {
      if (Array.isArray(value)) {
        for (const item of value) {
          keysMatch(item, (schema["items"] ?? {}) as Record<string, unknown>, `${at}[]`);
        }
      } else if (typeof value === "object" && value !== null && Array.isArray(schema["required"])) {
        expect(Object.keys(value), at).toEqual(schema["required"]);
        const props = schema["properties"] as Record<string, Record<string, unknown>>;
        for (const [k, v] of Object.entries(value)) {
          const sub = props[k] ?? {};
          keysMatch(
            v,
            (Array.isArray(sub["anyOf"]) ? (sub["anyOf"] as Record<string, unknown>[])[1] : sub) ??
              {},
            `${at}.${k}`,
          );
        }
      }
    };
    keysMatch(JSON.parse(a), REPORT_SCHEMA, "$");
  });

  it("interpreters are named, never located; untrusted text is sanitised", () => {
    const input = measured({ "src/a.ts": ["killed"] });
    const execution = input.execution as NonNullable<ReportInput["execution"]>;
    const id = [...execution.outcomes.keys()][0] ?? "";
    const { report } = build({
      ...input,
      environment: {
        ...input.environment,
        node: "/usr/local/bin/node 22.18.0",
        python: "/Users/me/.venv/bin/python3",
      },
      execution: {
        ...execution,
        outcomes: new Map([
          [
            id,
            outcome("killed", {
              killedBy: "a\u001b[2Jb",
              failureMessage: `x${String.fromCodePoint(0x202e)}y\u0007`,
            }),
          ],
        ]),
      },
    });
    expect(report.run.node).toBe("node 22.18.0");
    expect(report.run.python).toBe("python3");
    expect(report.mutants[0]?.killedBy).toBe("a[2Jb");
    expect(report.mutants[0]?.failureMessage).toBe("x\\u{202E}y");
  });
});
