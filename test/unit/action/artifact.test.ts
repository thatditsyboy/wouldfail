import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_ARTIFACT_BYTES, parseArtifact, readArtifact } from "../../../src/action/artifact.ts";
import { nodeFs } from "../../../src/core/fs-port.ts";
import { makeReport } from "../../harness/action.ts";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const runs = Number(process.env["FAST_CHECK_RUNS"] ?? 100);

describe("artifact validation (SEC-06, SEC-70)", () => {
  it("accepts a schema-valid report", () => {
    const report = makeReport({ mutants: [{ status: "killed" }, { status: "survived" }] });
    expect(parseArtifact(bytes(report))).toEqual({ kind: "ok", report });
  });

  it("TC-ACT-021 / TC-SEC-025 rejects unknown keys, __proto__, negative counts and huge files", () => {
    const report = makeReport({ mutants: [{ status: "killed" }] });
    const extra = { ...report, extra: true };
    const proto = JSON.parse(
      JSON.stringify(report).replace(
        '"schemaVersion":1',
        '"__proto__":{"polluted":1},"schemaVersion":1',
      ),
    );
    const negative = { ...report, summary: { ...report.summary, caught: -1 } };
    for (const value of [extra, proto, negative]) {
      expect(parseArtifact(bytes(value)).kind).toBe("invalid");
    }
    // The size guard alone: a valid report padded with JSON whitespace to one byte over the cap.
    // The same report at exactly the cap parses, so only the 5 MiB check can reject it.
    const pad = (total: number) =>
      Buffer.concat([bytes(report), Buffer.alloc(total - bytes(report).length, 32)]);
    expect(parseArtifact(pad(MAX_ARTIFACT_BYTES)).kind).toBe("ok");
    expect(parseArtifact(pad(MAX_ARTIFACT_BYTES + 1))).toEqual({
      kind: "invalid",
      problem: "larger than 5 MiB",
    });
    expect(parseArtifact(Buffer.from("not json")).kind).toBe("invalid");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("TC-SEC-108c refuses __proto__ inside a map the schema otherwise accepts", () => {
    // timing.perMutantMs takes any key, so only the forbidden-key rule stands between a
    // `__proto__` key and the parser. An ordinary key in the same place parses.
    const text = (key: string) =>
      JSON.stringify(makeReport()).replace('"perMutantMs":{}', `"perMutantMs":{"${key}":5}`);
    expect(text("m1")).toContain('"perMutantMs":{"m1":5}');
    expect(parseArtifact(Buffer.from(text("m1"))).kind).toBe("ok");
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(parseArtifact(Buffer.from(text(key)))).toEqual({
        kind: "invalid",
        problem: expect.stringMatching(/forbidden key$/),
      });
    }
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("rejects reports whose numbers do not add up (02 §3.1 invariants)", () => {
    const report = makeReport({ mutants: [{ status: "killed" }, { status: "survived" }] });
    const wrongScore = { ...report, summary: { ...report.summary, score: 1 } };
    const wrongCaught = { ...report, summary: { ...report.summary, caught: 2, scored: 3 } };
    const errorWithoutCause = { ...report, summary: { ...report.summary, verdict: "error" } };
    const hiddenSurvivor = {
      ...report,
      mutants: report.mutants.filter((m) => m.status !== "survived"),
    };
    for (const value of [wrongScore, wrongCaught, errorWithoutCause, hiddenSurvivor]) {
      expect(parseArtifact(bytes(value)).kind).toBe("invalid");
    }
  });

  it("TC-SEC-026 reads exactly one regular file and never follows a symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-art-"));
    try {
      expect(readArtifact(nodeFs, dir).kind).toBe("missing");
      writeFileSync(join(dir, "real.json"), JSON.stringify(makeReport()));
      symlinkSync(join(dir, "real.json"), join(dir, "results.json"));
      expect(readArtifact(nodeFs, dir)).toEqual({ kind: "invalid", problem: "not a regular file" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TC-SEC-108c fuzz: any mutation is a valid parse or the fixed rejection, never a throw", () => {
    const base = makeReport({
      mutants: [{ status: "killed" }, { status: "uncovered" }],
      tamper: [{}],
    });
    const paths = [
      "summary.caught",
      "summary.score",
      "run.seed",
      "mutants",
      "tamper",
      "schemaVersion",
      "tool.name",
      "run.range.base",
      "files",
    ];
    const values = fc.oneof(
      fc.integer({ min: -5, max: 5 }),
      fc.double(),
      fc.string({ maxLength: 50 }),
      fc.constant(null),
      fc.constant("x".repeat(70_000)),
      fc.array(fc.integer(), { maxLength: 3 }),
      fc.dictionary(fc.constantFrom("__proto__", "constructor", "a"), fc.integer()),
    );
    fc.assert(
      fc.property(fc.constantFrom(...paths), values, fc.boolean(), (path, value, addKey) => {
        const doc = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
        const keys = path.split(".");
        let target = doc;
        for (const key of keys.slice(0, -1)) {
          target = target[key] as Record<string, unknown>;
        }
        target[keys.at(-1) ?? ""] = value;
        // An own `__proto__` key: assigning doc["__proto__"] would set the prototype instead, and
        // JSON.stringify would then drop it before it reached the parser.
        if (addKey) {
          Object.defineProperty(doc, "__proto__", {
            value: { polluted: true },
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        const text = JSON.stringify(doc);
        expect(text.includes('"__proto__":{"polluted":true}')).toBe(addKey);
        const result = parseArtifact(Buffer.from(text));
        expect(["ok", "invalid"]).toContain(result.kind);
        // Rejected whatever else the mutation broke; the guard alone is pinned in the test above.
        if (addKey) {
          expect(result.kind).toBe("invalid");
        }
        expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      }),
      { numRuns: runs },
    );
  });
});
