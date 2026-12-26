/**
 * TC-SEC-124: every string a report carries is redacted at the report model's boundary, before
 * any cap, sanitising or splitting, or is structural and named with the reason.
 *
 * - `REDACTED_REPORT_FIELDS` (here) and `NOT_REDACTED_REPORT_FIELDS` (src/report/redact-input.ts)
 *   together are exactly the string fields of the report schema: a new field on neither list
 *   fails this test until someone decides which list it belongs to.
 * - A secret planted in every redacted input field appears nowhere in the report, also when a
 *   field is longer than its cap and the secret straddles the cut.
 * - Two failing test IDs that only redaction makes equal are still counted twice.
 * - The redactor catches PEM keys and JWTs in the forms runners print them (written-out `\n`,
 *   URL-encoded, a key cut before its END line).
 * - A test ID with backticks cannot leave its code span in the comment.
 */
import { describe, expect, it } from "vitest";
import { UNCONFIRMED_KILL } from "../../../src/core/mutant-types.ts";
import { reportSchema } from "../../../src/core/report-schema.ts";
import { createRedactor, REDACTED } from "../../../src/env/redact.ts";
import { buildReport, renderMarkdown } from "../../../src/report/index.ts";
import type { ReportInput } from "../../../src/report/input.ts";
import { NOT_REDACTED_REPORT_FIELDS } from "../../../src/report/redact-input.ts";
import { activeNodes, noProblems } from "../../harness/gfm.ts";
import {
  mutantRecords,
  outcome,
  planOf,
  reportInput,
  scopeOfFiles,
  sourceFile,
} from "../../harness/report.ts";

/** Report string fields filled from redacted input fields. */
const REDACTED_REPORT_FIELDS = [
  "run.range.input",
  "run.range.defaultBranch",
  "run.changedTests[].id",
  "run.changedTests[].pattern",
  "summary.error.message",
  "summary.error.hint",
  "summary.error.failingTests[]",
  "summary.error.details[].message",
  "summary.error.details[].hint",
  "summary.error.details[].failingTests[]",
  "mutants[].function",
  "mutants[].original",
  "mutants[].replacement",
  "mutants[].lineText.original",
  "mutants[].lineText.mutated",
  "mutants[].statusReason",
  "mutants[].tests[]",
  "mutants[].coveringTests[]",
  "mutants[].killedBy",
  "mutants[].failureMessage",
  "mutants[].failingTests[]",
  "tamper[].message",
  "tamper[].evidence",
  "tamper[].fix",
  "notices[].message",
];

type Json = Record<string, unknown>;

/** Every path in the schema whose value can be a string. */
function stringPaths(node: Json, at: string, out: Set<string>): void {
  const variants = (node["anyOf"] as Json[] | undefined) ?? [node];
  for (const v of variants) {
    if (v["type"] === "string" || typeof v["const"] === "string") {
      out.add(at);
    }
    if (v["type"] === "array" && v["items"] !== undefined) {
      stringPaths(v["items"] as Json, `${at}[]`, out);
    }
    if (v["type"] === "object" && v["properties"] !== undefined) {
      for (const [key, child] of Object.entries(v["properties"] as Record<string, Json>)) {
        stringPaths(child, at === "" ? key : `${at}.${key}`, out);
      }
    }
  }
}

describe("TC-SEC-124 the redaction field list", () => {
  it("covers every string field of the report schema, each on exactly one list", () => {
    const all = new Set<string>();
    stringPaths(reportSchema() as Json, "", all);
    // `tool.name` and `schemaVersion` are constants; `timing.perMutantMs` keys are mutant ids.
    all.delete("tool.name");
    const listed = [...REDACTED_REPORT_FIELDS, ...Object.keys(NOT_REDACTED_REPORT_FIELDS)];
    expect(new Set(listed).size).toBe(listed.length);
    expect([...all].sort()).toEqual([...listed].sort());
  });
});

const SECRET = `ghp_${"K".repeat(36)}`;
const LEAK = "K".repeat(12);
const redact = createRedactor(["denied-literal-value"]);

describe("TC-SEC-124 the boundary redacts before it cuts", () => {
  it("a secret in every redacted input field appears nowhere in the report", () => {
    const s = (label: string) => `${label} ${SECRET} denied-literal-value`;
    const [m1] = mutantRecords([{ file: "src/a.ts" }]);
    if (m1 === undefined) {
      throw new Error("no mutant");
    }
    const record = {
      ...m1,
      function: s("fn"),
      original: s("orig"),
      replacement: s("repl"),
      lineText: { original: s("line"), mutated: s("mut") },
    };
    const report = buildReport(
      reportInput({
        redact,
        range: {
          input: s("range"),
          kind: "merge-base",
          base: "a".repeat(40),
          head: "b".repeat(40),
          defaultBranch: s("main"),
        },
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        generation: {
          plan: planOf([record]),
          parseErrors: [],
          files: [{ path: "src/a.ts", mutants: 1, uncovered: [], reason: null }],
        },
        execution: {
          outcomes: new Map([
            [
              "m1",
              outcome("killed", {
                tests: [s("test")],
                coveringTests: [s("covering")],
                killedBy: s("killer"),
                failureMessage: s("failure"),
                failingTests: [s("failing")],
              }),
            ],
          ]),
          canaries: { count: 2, passed: 2 },
          anomalies: 0,
          noCoveringTests: [],
        },
        tamper: [
          {
            rule: "T01",
            severity: "warn",
            file: "src/a.test.ts",
            line: 1,
            baseLine: null,
            message: s("msg"),
            evidence: s("ev"),
            fix: s("fix"),
          },
        ],
        changedTests: [
          { id: s("changed"), file: "src/a.test.ts", change: "added", pattern: s("pattern") },
        ],
        notices: [{ code: "WF-W209", message: s("notice") }],
        noBail: true,
      }),
    ).report;
    const text = JSON.stringify(report);
    expect(text).not.toContain(LEAK);
    expect(text).not.toContain("denied-literal-value");
    expect(text).toContain(REDACTED);

    const failing = buildReport(
      reportInput({
        redact,
        errors: [
          {
            code: "WF-E306",
            message: s("cause"),
            hint: s("hint"),
            // Two IDs that differ only in their secrets: redaction makes them equal.
            failingTests: [`login[${SECRET}]`, `login[ghp_${"J".repeat(36)}]`],
          },
        ],
      }),
    ).report;
    const json = JSON.stringify(failing);
    expect(json).not.toContain(LEAK);
    expect(json).not.toContain("J".repeat(12));
    expect(failing.summary.error?.failingTestCount).toBe(2);
    expect(failing.summary.error?.failingTests).toHaveLength(2);
  });

  it("a secret that straddles a field's cap is redacted whole, never cut in half first", () => {
    // `tests[]` is capped at 1024 characters: the token starts 10 characters before the cut.
    const id = `${"x".repeat(1014)}${SECRET}`;
    const [m1] = mutantRecords([{ file: "src/a.ts" }]);
    if (m1 === undefined) {
      throw new Error("no mutant");
    }
    const report = buildReport(
      reportInput({
        redact,
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        generation: {
          plan: planOf([m1]),
          parseErrors: [],
          files: [{ path: "src/a.ts", mutants: 1, uncovered: [], reason: null }],
        },
        execution: {
          outcomes: new Map([["m1", outcome("killed", { tests: [id], killedBy: id })]]),
          canaries: { count: 2, passed: 2 },
          anomalies: 0,
          noCoveringTests: [],
        },
      }),
    ).report;
    const text = JSON.stringify(report);
    expect(text).not.toContain("ghp_KKK");
    expect(text).not.toMatch(/K{6}/);
  });
});

describe("TC-SEC-124 the forms runners print secrets in", () => {
  const PEM_BODY = "MIIEowIBAAKCAQEAsecretbody";
  it.each([
    [
      "real newlines",
      `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`,
    ],
    [
      "written-out \\n (pytest IDs, JSON)",
      `-----BEGIN RSA PRIVATE KEY-----\\n${PEM_BODY}\\n-----END RSA PRIVATE KEY-----`,
    ],
    [
      "URL-encoded",
      `-----BEGIN%20RSA%20PRIVATE%20KEY-----%0A${PEM_BODY}%0A-----END%20RSA%20PRIVATE%20KEY-----`,
    ],
    [
      "spaces as underscores (pytest IDs)",
      `-----BEGIN_RSA_PRIVATE_KEY-----_${PEM_BODY}_-----END_RSA_PRIVATE_KEY-----`,
    ],
    ["cut before its END line", `test_login[-----BEGIN PRIVATE KEY-----\\n${PEM_BODY}`],
  ])("a PEM key, %s", (_, text) => {
    expect(redact(`id[${text}]`)).not.toContain("secretbody");
  });

  const JWT = `eyJ${"h".repeat(12)}.eyJ${"p".repeat(12)}.${"s".repeat(16)}`;
  it.each([
    ["plain", JWT],
    ["URL-encoded inside a query", `token%3D${JWT}%26x`],
    ["JSON-escaped", JSON.stringify({ t: JWT }).slice(1, -1)],
    ["in a vitest title", `login > ${JWT}`],
  ])("a JWT, %s", (_, text) => {
    expect(redact(text)).not.toContain("p".repeat(12));
  });
});

describe("TC-SEC-124 a test ID with backticks in the comment", () => {
  it("stays inside its code span: no mention, link or HTML outside it", () => {
    const hostile = "a `b` ``c`` ``` @owner <img src=x> [x](https://evil.example)";
    const report = buildReport(
      reportInput({
        redact,
        errors: [{ code: "WF-E306", message: "tests fail", failingTests: [hostile] }],
      }),
    ).report;
    const body = renderMarkdown(report);
    const line = body.split("\n").find((l) => l.includes("Failing:")) ?? "";
    expect(line).toContain("@owner");
    // The sticky marker is the only HTML; the only links are wouldfail's own docs.
    const html = (value: string) => value.startsWith("<!-- wouldfail:");
    const url = (u: string) => u.startsWith("https://github.com/thatditsyboy/wouldfail/");
    expect(activeNodes(body, html, url)).toEqual(noProblems);
  });
});

describe("TC-SEC-124 with the P4-D15 and P4-D18 paths: redaction comes first there too", () => {
  const s = (label: string) => `${label} ${SECRET} denied-literal-value`;
  // Mutants in every state the unknowns rule reads, each with a secret in every free-text field.
  function input(
    statuses: ReadonlyArray<"killed" | "survived" | "budget" | "unconfirmed">,
    extra = {},
  ) {
    const records = mutantRecords(statuses.map(() => ({ file: "src/a.ts" }))).map((m) => ({
      ...m,
      function: s("fn"),
      original: s("orig"),
      replacement: s("repl"),
      lineText: { original: s("line"), mutated: s("mut") },
    }));
    const outcomes = new Map(
      records.map((m, i) => {
        const st = statuses[i] ?? "killed";
        const text = {
          tests: [s("test")],
          coveringTests: [s("covering")],
          failureMessage: s("failure"),
          failingTests: [s("failing")],
        };
        const o =
          st === "budget"
            ? outcome("not-run", { ...text, statusReason: "budget" })
            : st === "unconfirmed"
              ? outcome("not-run", { ...text, statusReason: UNCONFIRMED_KILL })
              : outcome(st, { ...text, killedBy: st === "killed" ? s("killer") : null });
        return [m.id, o] as const;
      }),
    );
    return reportInput({
      redact,
      scope: scopeOfFiles([sourceFile("src/a.ts")]),
      generation: {
        plan: planOf(records),
        parseErrors: [],
        files: [{ path: "src/a.ts", mutants: records.length, uncovered: [], reason: null }],
      },
      execution: { outcomes, canaries: { count: 2, passed: 2 }, anomalies: 0, noCoveringTests: [] },
      notices: [{ code: "WF-W209", message: s("notice") }],
      noBail: true,
      ...extra,
    });
  }
  const clean = (built: ReturnType<typeof buildReport>) => {
    const text = JSON.stringify(built.report) + JSON.stringify(built.advisories);
    expect(text).not.toContain(LEAK);
    expect(text).not.toContain("denied-literal-value");
    expect(text).toContain(REDACTED);
  };

  it("P4-D15 WF-E307, where not-run mutants and unconfirmed kills could change the outcome", () => {
    const built = buildReport(
      input([
        ...Array(12).fill("killed"),
        ...Array(5).fill("budget"),
        ...Array(4).fill("unconfirmed"),
      ]),
    );
    expect(built.report.summary.error?.code).toBe("WF-E307");
    clean(built);
  });

  it("P4-D15 WF-W210, where they cannot: the notice carries counts only", () => {
    const built = buildReport(input([...Array(20).fill("killed"), "unconfirmed"]));
    expect(built.report.summary.error).toBeNull();
    expect(built.advisories.map((a) => a.code)).toEqual(["WF-W210"]);
    clean(built);
  });

  it("PE-28 unmeasured: every mutant excluded, and beside one that did not run (WF-E307)", () => {
    const excluded = input(["killed", "killed"]);
    const generation = excluded.generation;
    if (generation === null || excluded.execution === null) {
      throw new Error("input() has generation and execution");
    }
    const mutants = generation.plan.mutants.map((m) => ({
      ...m,
      status: "equivalent" as const,
      statusReason: "pattern:clamp",
    }));
    const nothing: ReportInput = {
      ...excluded,
      generation: { ...generation, plan: { ...generation.plan, mutants, dispatch: [] } },
      execution: { ...excluded.execution, outcomes: new Map() },
    };
    const built = buildReport(nothing);
    expect(built.report.summary).toMatchObject({ verdict: "unmeasured", error: null });
    expect(built.report.mutants).toHaveLength(2);
    clean(built);
    // With an error the unmeasured file is still listed, and the error text is redacted too.
    const failed = buildReport({
      ...nothing,
      errors: [
        {
          code: "WF-E307",
          message: s("cause"),
          hint: s("hint"),
          // Two IDs that only redaction makes equal stay two.
          failingTests: [`login[${SECRET}]`, `login[ghp_${"J".repeat(36)}]`],
        },
      ],
    });
    expect(failed.report.summary).toMatchObject({ verdict: "error", exitCode: 3 });
    expect(failed.report.summary.error?.failingTestCount).toBe(2);
    expect(failed.report.summary.error?.failingTests).toHaveLength(2);
    expect(new Set(failed.report.summary.error?.failingTests).size).toBe(1);
    clean(failed);
  });

  it("P4-D18 WF-E307 for canaries that only timed out, and WF-E312 for one that failed", () => {
    for (const code of ["WF-E307", "WF-E312"] as const) {
      const built = buildReport(
        input(["killed", "survived", "killed"], {
          errors: [{ code, message: s("cause"), hint: s("hint"), failingTests: [s("canary")] }],
        }),
      );
      expect(built.report.summary.error?.code).toBe(code);
      clean(built);
    }
  });
});
