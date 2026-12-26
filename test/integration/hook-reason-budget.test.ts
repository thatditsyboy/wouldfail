// BT-16 through the real hook entry (CI 81c7c5d1, hook-feedback fx-pytest-py under load): the
// engine logs WF-W210 and WF-W209 while it runs, as a slow run does, and returns the worst report
// the caps allow. The block reason, notices included, stays within 3,500 bytes, names both codes
// and ends every line as a sentence. The notices are forced by the engine port, not by load.
import { afterEach, describe, expect, it } from "vitest";
import { advisoryOf } from "../../src/core/errors.ts";
import type { EngineResult } from "../../src/hook/engine.ts";
import { buildReport } from "../../src/report/index.ts";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import { hookRepo, stdoutJson, stop } from "../harness/hook.ts";
import { measured } from "../harness/report.ts";

const repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
});

const SRC = "export function f(a: number): number {\n  return a + 1;\n}\n";

/**
 * A near-worst hook report on the changed file: 40 survivors and 12 tamper findings with long
 * text, so the agent text sits at its byte budget before any notice is added.
 */
function nearWorst(): EngineResult {
  const tamper = Array.from({ length: 12 }, (_, i) => ({
    rule: "T02",
    severity: "error" as const,
    file: "src/a.ts",
    line: i + 1,
    span: "line" as const,
    baseLine: null,
    message: `an assertion was removed ${"x".repeat(150)}`,
    evidence: "e".repeat(200),
    fix: "f".repeat(200),
  }));
  const input = measured(
    { "src/a.ts": Array.from({ length: 40 }, () => "survived" as const) },
    { context: "hook", tamper },
  );
  return { kind: "report", report: buildReport(input).report };
}

const LINE_OK =
  /[.:)"]$|^#|^`{3,}|^(TAMPER|SURVIVED|UNCOVERED|EXCLUDED|CAUSE|ERROR|FAILING|NOTICE) |^and \d+ more|^Full report: |^$/;

describe("BT-16: the hook's block reason with notices from a slow run", () => {
  it("stays within 3,500 bytes, names every notice code and ends every line as a sentence", async () => {
    const r = hookRepo({
      base: { "src/a.ts": SRC },
      worktree: { "src/a.ts": SRC.replace("a + 1", "a - 1") },
    });
    repos.push(r);
    const result = await stop(r, {
      engine: (input) => {
        input.logger.advisory(
          advisoryOf(
            "WF-W210",
            "1,234 selected mutants did not run and 1,234 suspicious kills were not confirmed; counting them as survived would not change the outcome",
          ),
        );
        input.logger.advisory(
          advisoryOf(
            "WF-W209",
            "the change declares node >=99, which excludes node 22.18.0 that ran the tests",
          ),
        );
        // WF-W212 is not in this catalogue yet (state-reset adds it); its text, verbatim.
        input.logger.advisory({
          code: "WF-W212" as never,
          message: "the tests ran with the real HOME, which is not reset between runs",
          hint: "pass `--isolate-home` so every run gets an empty HOME, as the Action always does",
        });
        // WF-W218 was withdrawn (coordinator 2026-12-24 20:40): a long WF-W206 takes its place.
        input.logger.advisory(
          advisoryOf(
            "WF-W206",
            `the input ${"x".repeat(200)} was ignored: hook mode reads policy from the default branch`,
          ),
        );
        return nearWorst();
      },
    });
    const reason = stdoutJson(result).reason ?? "";
    const reasonBytes = Buffer.byteLength(reason, "utf8");
    const codes = [...reason.matchAll(/WF-W\d{3}/g)].map((m) => m[0]);
    const bad = reason.split("\n").filter((l) => !LINE_OK.test(l.trim()));
    const label = `reasonBytes=${reasonBytes} notices=${[...new Set(codes)].join(",")}\nnot a sentence:\n${bad.join("\n")}\n${result.log}`;
    expect(result.decision.action, label).toBe("block");
    expect(reasonBytes, label).toBeLessThanOrEqual(3500);
    expect(codes, label).toEqual(
      expect.arrayContaining(["WF-W210", "WF-W209", "WF-W212", "WF-W206"]),
    );
    expect(bad, label).toEqual([]);
  }, 120_000);
});
