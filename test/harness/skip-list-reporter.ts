/**
 * Named skips (DECISIONS "Named skips", 2026-12-24): after every run, list each skipped or todo test by
 * file and full name with its reason, so no skip is silent in a CI log. Under CI the run also fails
 * when a skip is not on test/skip-allowlist.json, or an entry there matches no skip
 * (`skipProblems`). A run filtered by name or to a subset is listed, not enforced.
 */
import { readFileSync } from "node:fs";
import type { Reporter, TestModule, Vitest } from "vitest/node";
import { type AllowedSkip, type SkippedTest, skipProblems } from "./skip-policy.ts";

const NO_REASON = "no reason given (a static skipIf, runIf or .skip)";

export class SkipListReporter implements Reporter {
  #filtered = false;

  onInit(vitest: Vitest): void {
    const pattern = vitest.config.testNamePattern;
    this.#filtered = pattern !== undefined && String(pattern) !== "";
  }

  onTestRunEnd(modules: readonly TestModule[]): void {
    const skipped: SkippedTest[] = [];
    const tests = new Set<string>();
    for (const mod of modules) {
      for (const test of mod.children.allTests()) {
        const result = test.result();
        tests.add(`${mod.relativeModuleId} > ${test.fullName}`);
        // C13: an it.todo is a test that does not run, so it is listed and enforced like a skip.
        if (result.state === "skipped") {
          skipped.push({
            file: mod.relativeModuleId,
            fullName: test.fullName,
            note: result.note,
            todo: test.options.mode === "todo",
          });
        }
      }
    }
    const rows = skipped.map(
      (t) =>
        `  - ${t.todo === true ? "(todo) " : ""}${t.file} > ${t.fullName}: ${t.note ?? NO_REASON}`,
    );
    process.stdout.write(`\nSkipped tests: ${rows.length}\n${rows.map((r) => `${r}\n`).join("")}`);
    if (process.env["CI"] === undefined || this.#filtered) {
      return;
    }
    const allowlist = (
      JSON.parse(readFileSync(new URL("../skip-allowlist.json", import.meta.url), "utf8")) as {
        skips: AllowedSkip[];
      }
    ).skips;
    const problems = skipProblems({
      skipped,
      allowlist,
      files: new Set(modules.map((m) => m.relativeModuleId)),
      env: process.env,
      platform: process.platform,
      tests,
    });
    if (problems.length > 0) {
      process.stdout.write(
        `\nSkip policy: ${problems.length} problem(s)\n${problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      process.exitCode = 1;
    }
  }
}
