/**
 * SZ-1 (PLAN §3.6.32): the bundle is whitespace-minified only, so an internal error (exit 4)
 * still prints a stack that names wouldfail's own functions (FR-103, TC-CLI-008). Built with the
 * same `bundleOptions` as the release, plus the test-only faults.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions, CLI_ENTRIES } from "../../scripts/build.mjs";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
let root = "";
let repo: FixtureRepo;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "wf-stack-"));
  mkdirSync(join(root, "bin"));
  copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(root, "bin", "wouldfail.cjs"));
  await build(
    bundleOptions({
      entryPoints: { ...CLI_ENTRIES },
      outdir: join(root, "dist"),
      version: "0.0.0",
      testFaults: true,
    }),
  );
  repo = createFixtureRepo({
    base: { "src/a.ts": "export const a = 1;\n" },
    head: { "src/a.ts": "export const a = 2;\n" },
  });
}, 120_000);

afterAll(() => {
  repo?.cleanup();
  rmSync(root, { recursive: true, force: true });
});

describe("SZ-1 whitespace-only minification keeps stack traces readable", () => {
  it("the bundle has no sourcemap and keeps function names", () => {
    const files = readdirSync(join(root, "dist"), { recursive: true }).map(String);
    expect(files.filter((f) => f.endsWith(".map"))).toEqual([]);
    const text = files
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => readFileSync(join(root, "dist", f), "utf8"))
      .join("\n");
    expect(text).toContain("function runCommand(");
    expect(text).not.toContain("sourceMappingURL");
  });

  it("exit 4 prints the version line and a stack naming wouldfail's functions", () => {
    const result = spawnSync(
      process.execPath,
      [join(root, "bin", "wouldfail.cjs"), "main...feature"],
      {
        cwd: repo.dir,
        env: { PATH: process.env["PATH"], HOME: repo.home, WOULDFAIL_TEST_FAULT: "throw" },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(result.status, result.stderr).toBe(4);
    expect(result.stderr).toContain("wouldfail 0.0.0 (node ");
    expect(result.stderr).toMatch(/^\s+at runCommand \(/m);
  });
});
