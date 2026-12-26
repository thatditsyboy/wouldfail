/**
 * The report v1 JSON Schema (draft 2020-12), built from the declarations in `report-types.ts`.
 * `schema/report.v1.json` is generated from `reportSchemaText()` and drift-checked (Q11). Every
 * object lists all its keys as required and allows no others; repo-derived strings are marked
 * `x-wouldfail-untrusted` (R30); path fields can never be absolute (R13, OQ-06).
 */
import { COUNTED_AS_MISSED, OPERATOR_PRIORITY } from "./mutant-types.ts";
import { LINE_SKIP_REASONS, MUTANT_STATUSES, UNMEASURED_REASONS } from "./report-types.ts";

type Json = { [key: string]: unknown };

export const REPORT_SCHEMA_ID = "https://unpkg.com/wouldfail/schema/report.v1.json";

/** Repo-derived text (R30): marked untrusted for consumers that render it. */
const untrusted = (maxLength: number): Json => ({
  type: "string",
  maxLength,
  "x-wouldfail-untrusted": true,
});
/** A repo-relative POSIX path: never absolute, never a home or drive path (R13, OQ-06). */
const path = (): Json => ({
  type: "string",
  maxLength: 4096,
  pattern: "^(?![/\\\\~])(?![A-Za-z]:)",
  "x-wouldfail-untrusted": true,
});
const str = (maxLength = 256): Json => ({ type: "string", maxLength });
const int = (minimum = 0, maximum?: number): Json =>
  maximum === undefined ? { type: "integer", minimum } : { type: "integer", minimum, maximum };
const bool = (): Json => ({ type: "boolean" });
const fraction = (): Json => ({ type: "number", minimum: 0, maximum: 1 });
const nul = (schema: Json): Json => ({ anyOf: [{ type: "null" }, schema] });
const enumOf = (values: readonly unknown[]): Json => ({ enum: [...values] });
const arr = (items: Json, maxItems?: number): Json =>
  maxItems === undefined ? { type: "array", items } : { type: "array", items, maxItems };
const obj = (properties: Record<string, Json>): Json => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

const VERDICTS = ["pass", "warn", "fail"] as const;

/**
 * Closed-set text fields (P6-W1): a report read back from an artifact is untrusted, so the fields
 * wouldfail only ever fills from fixed words are held to them. `floorReason` is one of the
 * `score.ts` reasons or `0/N caught`; the scope and generation reasons are lower-case words
 * (`skipped: comment, string`, `not mutated: no generator for this language in this build`).
 */
const FLOOR_REASON: Json = {
  type: "string",
  pattern:
    "^(?:no covering tests|no mutant in this file could be measured|0/[1-9]\\d{0,8} caught)$",
};
const reasonWords = (maxLength: number): Json => ({
  type: "string",
  maxLength,
  pattern: "^[a-z0-9][a-z0-9 ,:/-]*$",
});

function runSchema(): Json {
  return obj({
    range: obj({
      input: nul(untrusted(512)),
      kind: enumOf(["worktree", "merge-base", "two-dot"]),
      base: { type: "string", pattern: "^[0-9a-f]{40}$" },
      head: { type: "string", pattern: "^(?:[0-9a-f]{40}|WORKTREE)$" },
      defaultBranch: nul(untrusted(256)),
    }),
    mode: enumOf(["gate", "observe"]),
    failOn: enumOf(["fail", "warn"]),
    failOnUnmeasured: bool(),
    context: enumOf(["cli", "hook", "action"]),
    policySource: enumOf(["worktree", "base", "file", "defaults"]),
    seed: nul(int(0, 4294967295)),
    thresholds: obj({
      warnBelow: fraction(),
      failBelow: fraction(),
      minMutants: int(0, 1000),
      fileFloor: enumOf(["warn", "fail", "off"]),
    }),
    caps: obj({ maxMutants: int(0), maxMutantsPerLine: int(0), budgetSec: int(0) }),
    concurrency: int(1),
    packages: arr(
      obj({
        root: path(),
        runner: enumOf(["vitest", "jest", "pytest", "cmd"]),
        runnerVersion: nul(str(64)),
        selection: enumOf(["related", "all", "none"]),
      }),
    ),
    node: str(64),
    python: nul({ ...str(256), pattern: "^(?![/\\\\~])(?![A-Za-z]:)" }),
    pythonVersion: nul(str(64)),
    platform: str(64),
    candidates: int(0),
    sampled: bool(),
    incomplete: bool(),
    canaries: obj({ count: int(0), passed: int(0) }),
    anomalies: int(0),
    staleEquivalents: arr(untrusted(1024)),
    linesSampled: nul(obj({ mutated: int(0), total: int(0) })),
    filesSampled: nul(obj({ sampled: int(0), total: int(0) })),
    linesSkipped: obj(Object.fromEntries(LINE_SKIP_REASONS.map((r) => [r, int(0)]))),
    notRunReason: nul(enumOf(["cannot-measure"])),
    startedAt: {
      type: "string",
      pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$",
    },
    noBail: bool(),
    changedTests: arr(
      obj({
        id: untrusted(1024),
        file: path(),
        change: enumOf(["added", "modified"]),
        pattern: untrusted(2048),
      }),
    ),
    // P7-15: binds an Action results.json to the analyze step that wrote it; null elsewhere.
    nonce: nul({ type: "string", pattern: "^[0-9]{1,20}\\.[0-9]{1,10}\\.[0-9a-f]{32}$" }),
  });
}

function errorDetail(): Record<string, Json> {
  return {
    code: { type: "string", pattern: "^WF-E\\d{3}$" },
    class: enumOf(["usage", "environment", "repo", "internal"]),
    message: untrusted(2000),
    hint: str(1000),
    failingTests: arr(untrusted(1024), 10),
    failingTestCount: int(0),
  };
}

function summarySchema(): Json {
  return obj({
    verdict: enumOf([...VERDICTS, "unmeasured", "error"]),
    scoreVerdict: enumOf([...VERDICTS, "unmeasured"]),
    tamperVerdict: enumOf(VERDICTS),
    floorVerdict: enumOf(VERDICTS),
    score: nul(fraction()),
    caught: int(0),
    scored: int(0),
    counts: obj({ killed: int(0), timeout: int(0), survived: int(0), uncovered: int(0) }),
    excluded: obj({ invalid: int(0), ignored: int(0), equivalent: int(0), notRun: int(0) }),
    tamper: obj({ errors: int(0), warnings: int(0) }),
    exitCode: enumOf([0, 1, 2, 3, 4]),
    error: nul(
      obj({
        ...errorDetail(),
        causes: arr({ type: "string", pattern: "^WF-E\\d{3}$" }),
        details: arr(obj(errorDetail())),
      }),
    ),
  });
}

function mutantSchema(): Json {
  return obj({
    id: { type: "string", pattern: "^m[1-9]\\d*$" },
    fingerprint: untrusted(1024),
    file: path(),
    package: path(),
    function: untrusted(160),
    line: int(1),
    column: int(1),
    endLine: int(1),
    endColumn: int(1),
    anchor: obj({ line: int(1), endLine: int(1) }),
    operator: enumOf(OPERATOR_PRIORITY),
    original: untrusted(160),
    replacement: untrusted(160),
    lineText: obj({ original: untrusted(1000), mutated: untrusted(1000) }),
    status: enumOf(MUTANT_STATUSES),
    statusReason: {
      ...nul(untrusted(200)),
      description: `Why the mutant has this status, or null. A "survived" mutant whose reason starts with "${COUNTED_AS_MISSED}" gave no result (it did not run in time, or its test run ended early) and only counts as missed: leave it out when you count breaks the tests really missed.`,
    },
    duplicateOf: nul({ type: "string", pattern: "^m[1-9]\\d*$" }),
    tests: arr(untrusted(1024)),
    coveringTests: arr(untrusted(1024)),
    killedBy: nul(untrusted(1024)),
    failureMessage: nul(untrusted(500)),
    coveringTestsTruncated: bool(),
    failingTests: nul(arr(untrusted(1024))),
    failingTestsComplete: nul(bool()),
    escalated: bool(),
  });
}

function fileSchema(): Json {
  return obj({
    path: path(),
    role: enumOf(["source", "test", "config"]),
    language: nul(enumOf(["ts", "js", "py"])),
    changedLines: int(0),
    mutants: int(0),
    caught: int(0),
    scored: int(0),
    floor: nul(enumOf(VERDICTS)),
    floorReason: nul(FLOOR_REASON),
    noMutantReason: nul(reasonWords(200)),
    unmeasuredReason: nul(enumOf([...UNMEASURED_REASONS])),
    unsampledLines: arr(int(1)),
    skippedLines: arr(obj({ line: int(1), reason: enumOf(LINE_SKIP_REASONS) })),
  });
}

/** The report JSON Schema, deterministic key order. */
export function reportSchema(): Json {
  const top = obj({
    schemaVersion: { const: 1 },
    tool: obj({ name: { const: "wouldfail" }, version: str(64) }),
    run: runSchema(),
    summary: summarySchema(),
    files: arr(fileSchema()),
    skipped: arr(obj({ path: path(), reason: reasonWords(64) })),
    unmutated: arr(obj({ path: path(), reason: reasonWords(200) })),
    notSampled: arr(path()),
    mutants: arr(mutantSchema()),
    tamper: arr(
      obj({
        rule: { type: "string", pattern: "^T(?:\\d{2}(?:\\.[a-z]+)?|-[A-Z]+)$" },
        severity: enumOf(["error", "warn"]),
        file: path(),
        line: int(0),
        span: enumOf(["line", "file"]),
        baseLine: nul(int(1)),
        message: untrusted(2000),
        evidence: untrusted(1000),
        fix: str(1000),
      }),
    ),
    timing: obj({
      totalMs: int(0),
      phases: obj({
        scope: int(0),
        generate: int(0),
        sandbox: int(0),
        baseline: int(0),
        mutants: int(0),
        report: int(0),
      }),
      perMutantMs: { type: "object", additionalProperties: int(0) },
    }),
    // OQ-07, P8-11: the hook Stop's warnings and notices; empty elsewhere.
    notices: arr(
      obj({
        code: { type: "string", pattern: "^WF-[EW]\\d{3}$" },
        message: untrusted(1000),
      }),
      50,
    ),
  });
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: REPORT_SCHEMA_ID,
    title: "wouldfail report v1",
    description:
      "The `--format json` document and results.json. Generated from src/core/report-schema.ts; do not edit.",
    ...top,
  };
}

export function reportSchemaText(): string {
  return `${JSON.stringify(reportSchema(), null, 2)}\n`;
}
