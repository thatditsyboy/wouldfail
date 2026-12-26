/**
 * scripts/check-npx.mjs: an npx command with npx options before wouldfail and a flag after it
 * must put `--` before the package, or npm 10 and 11 take the flag (`npx --no wouldfail` then
 * `--format agent` reached wouldfail as the ref `agent`, WF-E302). The broken forms are built
 * from parts here so this file does not trip the check it tests.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkNpx, unsafeNpxLines } from "../../../scripts/check-npx.mjs";
import { listRepoFiles, ROOT } from "../../../scripts/lib/common.mjs";

const npx = (options: string, rest: string) => ["npx", options, rest].filter(Boolean).join(" ");

describe("check-npx", () => {
  it.each([
    npx("--no", "wouldfail --format agent"),
    npx("--no", "wouldfail --format json"),
    npx("-y", "wouldfail@0.1.0 --demo"),
    npx("-y", '"wouldfail@$ver" --demo'),
    npx("--no --yes", "wouldfail --version"),
  ])("flags %s", (command) => {
    expect(unsafeNpxLines(`Run \`${command}\` now.\n`)).toEqual([1]);
  });

  it.each([
    npx("--no --", "wouldfail --format agent"),
    npx("-y --", '"wouldfail@$ver" --demo'),
    npx("", "wouldfail --demo"),
    npx("--no", "wouldfail"),
    npx("--no", "wouldfail hook codex"),
    npx("--no", "wouldfail report-path"),
    npx("-y", "skills add x --yes"),
  ])("allows %s", (command) => {
    expect(unsafeNpxLines(`${command}\n`)).toEqual([]);
  });

  it("names the file and line, and skips plan/ and recorded results", () => {
    const root = mkdtempSync(join(tmpdir(), "wf-npx-"));
    try {
      const bad = `one\ntwo ${npx("--no", "wouldfail --format agent")}\n`;
      writeFileSync(join(root, "a.md"), bad);
      writeFileSync(join(root, "PLAN.md"), bad);
      expect(checkNpx(root, ["a.md", "PLAN.md", "plan/x.md", "bench/results/x.txt"])).toEqual([
        expect.stringMatching(/^a\.md:2: /),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the repository passes: docs, Skill, plugin, AGENTS.md, init text and reporter output", () => {
    expect(checkNpx(ROOT, listRepoFiles(ROOT))).toEqual([]);
  });
});
