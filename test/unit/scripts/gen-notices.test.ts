// TC-REL-021 / Q20: THIRD_PARTY_NOTICES.md is generated from the bundle's metafile with full
// licence texts, and shipped in the npm package.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fenceFor, packageNotice, renderNotices } from "../../../scripts/gen-notices.mjs";

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };

describe("third-party notices", () => {
  it("renders a table and each package's full licence text", () => {
    const text = renderNotices([
      { name: "a", version: "1.0.0", license: "MIT", text: "MIT text" },
      { name: "@b/c", version: "2.0.0", license: "BSD-3-Clause", text: "BSD text" },
    ]);
    expect(text).toContain("| a | 1.0.0 | MIT |");
    expect(text).toContain("## @b/c 2.0.0\n\n```text\nBSD text\n```");
  });

  it("review m11: a licence holding a fence gets a longer fence", () => {
    const text = renderNotices([
      { name: "a", version: "1.0.0", license: "MIT", text: "x\n```\n## not a heading\n```" },
    ]);
    expect(text).toContain("````text\nx\n```\n## not a heading\n```\n````");
    expect(fenceFor("no ticks")).toBe("```");
  });

  it("review m11: a bundled package without a licence or version field fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-notice-"));
    try {
      writeFileSync(join(dir, "LICENSE"), "text");
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }));
      expect(() => packageNotice("x", dir)).toThrow(/no "license" field/);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ license: "MIT" }));
      expect(() => packageNotice("x", dir)).toThrow(/no "version" field/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the licence file of an installed package", () => {
    const notice = packageNotice("picomatch");
    expect(notice.license).toBe("MIT");
    expect(notice.text).toMatch(/Permission is hereby granted/);
  });

  it("the committed file names every allowed bundled package that is bundled, and ships", () => {
    const committed = readFileSync("THIRD_PARTY_NOTICES.md", "utf8");
    for (const name of ["@babel/parser", "picomatch", "smol-toml"]) {
      expect(committed).toContain(`## ${name} `);
    }
    expect(pkg.files).toContain("THIRD_PARTY_NOTICES.md");
    expect(pkg.files).toContain("LICENSE");
  });
});
