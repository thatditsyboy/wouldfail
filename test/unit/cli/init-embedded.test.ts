// R-AG5 / TC-INI-017: init's embedded texts equal templates/ and integrations/ byte for byte, and
// nothing init can write names an unpinned `npx wouldfail` or `@latest` (SEC-58).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMBEDDED_FILES } from "../../../src/cli/init/embedded.ts";
import { createFixture, type Fixture } from "./init-fixture.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function filesUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((rel) => statSync(join(ROOT, dir, rel)).isFile())
    .map((rel) => `${dir}/${rel.split("\\").join("/")}`)
    .sort();
}

/** TC-INI-017: an `npx … wouldfail` that neither passes `--no` nor pins an exact version. */
function unpinnedNpx(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\bnpx((?:\s+-\S+)*)\s+wouldfail(@\S+)?/g)) {
    const flags = (match[1] ?? "").trim().split(/\s+/);
    const version = match[2] ?? "";
    if (!flags.includes("--no") && !/^@\d+\.\d+\.\d+$/.test(version)) {
      found.push(match[0]);
    }
  }
  return found;
}

describe("embedded files (R-AG5)", () => {
  it("embeds exactly the init sources", () => {
    expect(Object.keys(EMBEDDED_FILES).sort()).toEqual(
      [
        "templates/wouldfail.yml",
        "templates/wouldfail-badge.yml",
        "integrations/claude-settings/settings.local.json",
        "integrations/codex/hooks.json",
        "integrations/agents-md/AGENTS.md",
        ...filesUnder("integrations/skill/wouldfail"),
      ].sort(),
    );
  });

  it("every entry equals its source file byte for byte (regenerate: node scripts/gen-embedded.mjs)", () => {
    for (const [rel, text] of Object.entries(EMBEDDED_FILES)) {
      expect(Buffer.from(text, "utf8").equals(readFileSync(join(ROOT, rel))), rel).toBe(true);
    }
  });
});

describe("no unpinned npx in anything init writes (TC-INI-017)", () => {
  let fx: Fixture;
  beforeEach(() => {
    fx = createFixture();
  });
  afterEach(() => fx.cleanup());

  it("the linter flags the unpinned forms", () => {
    expect(unpinnedNpx("run `npx wouldfail --demo`")).toHaveLength(1);
    expect(unpinnedNpx("npx -y wouldfail hook claude")).toHaveLength(1);
    expect(unpinnedNpx("npx wouldfail@^0.1.0")).toHaveLength(1);
    expect(unpinnedNpx("npx --no wouldfail hook codex; npx wouldfail@0.1.0")).toEqual([]);
  });

  it("TC-INI-017 every embedded text and every file a full init writes is pinned", () => {
    const texts: Array<[string, string]> = Object.entries(EMBEDDED_FILES);
    fx.write("AGENTS.md", "# Agents\n");
    fx.write(".claude/settings.json", '{ "hooks": { "Stop": [] } }\n');
    for (const argv of [
      ["init", "--github", "--badge", "--config", "--agent", "all", "--no-install"],
      ["init", "--agent", "claude", "--project", "--no-install"],
    ]) {
      const result = fx.run(argv);
      expect(result.code, argv.join(" ")).toBe(0);
      expect(unpinnedNpx(result.stdout)).toEqual([]);
    }
    const written = fx.files();
    // OD-3: no .codex/hooks.json in v0.1.0.
    expect(written.length).toBe(12);
    expect(written).not.toContain(".codex/hooks.json");
    for (const rel of written) {
      texts.push([rel, fx.read(rel) ?? ""]);
    }
    for (const [name, text] of texts) {
      expect(text, name).not.toMatch(/@latest\b/);
      expect(unpinnedNpx(text), name).toEqual([]);
    }
  });
});
