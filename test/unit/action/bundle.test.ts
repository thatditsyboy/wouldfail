/**
 * TC-ACT-041 / W-38: the Action is one self-contained file. Every module it needs is in the
 * bundle Node reads at startup, so nothing is loaded from disk after the first child spawns and
 * overwriting files under `_actions/**` mid-run cannot change the run.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAction } from "../../../scripts/build.mjs";

describe("action bundle", () => {
  it("TC-ACT-041 is a single ESM file with no chunk, no dynamic import and no package import", async () => {
    const out = mkdtempSync(join(tmpdir(), "wf-action-bundle-"));
    try {
      await buildAction("0.0.0", out);
      const files = readdirSync(out, { recursive: true })
        .map(String)
        .filter((f) => !f.endsWith(".map") && !f.endsWith(".LEGAL.txt"));
      expect(files).toEqual(["index.mjs"]);
      const code = readFileSync(join(out, "index.mjs"), "utf8");
      expect(code).not.toMatch(/\bimport\(\s*["'`]\.{1,2}\//);
      const specifiers = [...code.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
      expect(specifiers.every((s) => s?.startsWith("node:"))).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});
