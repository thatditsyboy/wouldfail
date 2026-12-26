// TC-ERR-002 (docs anchor per code), TC-CFG-017 / Q12 (generated docs and schema match the
// sources), docs/cli.md equals --help (W-39).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderDocs } from "../../../scripts/gen-docs.mjs";
import { renderSchemas } from "../../../scripts/gen-schema.mjs";
import { helpText } from "../../../src/cli/help.ts";
import { ERROR_CATALOGUE } from "../../../src/core/errors.ts";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

describe("generated docs", () => {
  it("every committed generated file equals the generator output", async () => {
    const all = { ...(await renderDocs()), ...(await renderSchemas()) };
    for (const [rel, content] of Object.entries(all)) {
      expect(read(rel), rel).toBe(content);
    }
  });

  it("TC-ERR-002 docs/errors.md has exactly one anchor per catalogued code", () => {
    const anchors = [...read("docs/errors.md").matchAll(/^## (WF-[EW]\d{3})$/gm)].map((m) => m[1]);
    expect(anchors).toEqual(Object.keys(ERROR_CATALOGUE));
  });

  it("docs/cli.md is the --help text", () => {
    expect(read("docs/cli.md")).toContain(helpText("<version>"));
  });
});
