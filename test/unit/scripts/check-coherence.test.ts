// Q22 / TC-REL-019: version coherence across npm, the action release, the plugin and the skills.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  actionYmlVersion,
  checkCoherence,
  marketplaceVersions,
  skillVersion,
  statedVersions,
} from "../../../scripts/check-coherence.mjs";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "wf-coherence-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const skill = (v: string) => `---\nname: x\nmetadata:\n  version: "${v}"\n---\n\n# x\n`;

function repo(versions: { pkg: string; plugin: string; skillA: string; skillB: string }) {
  return {
    "package.json": JSON.stringify({ name: "wouldfail", version: versions.pkg }),
    "integrations/claude-plugin/.claude-plugin/plugin.json": JSON.stringify({
      version: versions.plugin,
    }),
    "integrations/skill/wouldfail/SKILL.md": skill(versions.skillA),
    "integrations/claude-plugin/skills/check/SKILL.md": skill(versions.skillB),
    "action-repo/action.yml": "name: wouldfail\nruns:\n  using: node24\n",
  };
}

describe("check-coherence (Q22, TC-REL-019)", () => {
  it("passes when every source agrees, with or without --version", () => {
    const root = fixture(repo({ pkg: "0.1.0", plugin: "0.1.0", skillA: "0.1.0", skillB: "0.1.0" }));
    const stated = statedVersions(root);
    expect(stated.map((s) => s.source)).toEqual([
      "package.json",
      "integrations/claude-plugin/.claude-plugin/plugin.json",
      "integrations/claude-plugin/skills/check/SKILL.md metadata.version",
      "integrations/skill/wouldfail/SKILL.md metadata.version",
    ]);
    expect(checkCoherence(stated)).toEqual([]);
    expect(checkCoherence(stated, "0.1.0")).toEqual([]);
  });

  it("names every file that disagrees", () => {
    const root = fixture(repo({ pkg: "0.1.0", plugin: "0.1.0", skillA: "0.0.9", skillB: "0.1.0" }));
    expect(checkCoherence(statedVersions(root))).toEqual([
      "integrations/skill/wouldfail/SKILL.md metadata.version: 0.0.9, expected 0.1.0 (package.json)",
    ]);
    expect(checkCoherence(statedVersions(root), "0.1.1")).toHaveLength(4);
  });

  it("reads marketplace.json only when it exists, and a wouldfail-version key in action.yml", () => {
    const root = fixture({
      ...repo({ pkg: "0.2.0", plugin: "0.2.0", skillA: "0.2.0", skillB: "0.2.0" }),
      ".claude-plugin/marketplace.json": JSON.stringify({
        name: "m",
        metadata: { version: "0.2.0" },
        plugins: [
          { name: "wouldfail", version: "0.1.0" },
          { name: "other", version: "9.9.9" },
        ],
      }),
      "action-repo/action.yml": "name: wouldfail\nwouldfail-version: '0.2.0'\n",
    });
    expect(checkCoherence(statedVersions(root))).toEqual([
      ".claude-plugin/marketplace.json plugins[wouldfail].version: 0.1.0, expected 0.2.0 (package.json)",
    ]);
  });

  it("flags a missing or malformed version", () => {
    expect(skillVersion("---\nname: x\n---\n")).toBeNull();
    expect(skillVersion(skill("1.2.3"))).toBe("1.2.3");
    expect(actionYmlVersion("name: x\n")).toBeNull();
    expect(marketplaceVersions('{"plugins":[]}')).toEqual([]);
    expect(
      checkCoherence([
        { source: "package.json", version: "1.0" },
        { source: "s", version: null },
      ]),
    ).toEqual(['package.json: "1.0" is not a semver version', "s: no version found"]);
    expect(checkCoherence([{ source: "package.json", version: "0.1.0" }], "v0.1.0")[0]).toMatch(
      /not a semver/,
    );
  });

  it("the real checkout is coherent today", () => {
    expect(checkCoherence(statedVersions())).toEqual([]);
  });
});
