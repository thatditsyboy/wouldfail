// Static checks for the Agent Skill, the plugin's /wouldfail:check skill and the AGENTS.md block
// (03 §1.5.7, TC-INI-011, TC-INI-012, TC-DST-013, SEC-58). The spec limits are from
// agentskills.io/specification and code.claude.com/docs/en/skills (docs/agents/sources.md).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OTHER_FLAGS } from "../../../src/cli/flags.ts";
import { type Frontmatter, parseFrontmatter, stringField } from "../../harness/frontmatter.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const PKG_VERSION = (JSON.parse(read("package.json")) as { version: string }).version;

const STANDALONE = "integrations/skill/wouldfail";
const PLUGIN_SKILL = "integrations/claude-plugin/skills/check";
const SKILLS = [STANDALONE, PLUGIN_SKILL];

/** Fields the Agent Skills spec allows; anything else fails claude.ai and Skills API packaging. */
const SPEC_FIELDS = new Set(["name", "description", "license", "compatibility", "metadata"]);
const NAME = /^(?!-)(?!.*--)[a-z0-9-]{1,64}(?<!-)$/;
/** 03 §2.6: the claim line the hook parses from `last_assistant_message`. */
const EM_DASH = String.fromCodePoint(0x2014);
const CLAIM = new RegExp(`^wouldfail-equivalent:\\s*(m\\d+)\\s*[${EM_DASH}-]\\s*(.{10,300})$`);

function skill(dir: string): Frontmatter {
  return parseFrontmatter(read(`${dir}/SKILL.md`));
}

function markdownLinks(text: string): string[] {
  return [...text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1] as string);
}

describe.each(SKILLS)("skill %s", (dir) => {
  const fm = skill(dir);

  it("uses only spec frontmatter fields", () => {
    for (const key of Object.keys(fm.fields)) {
      expect(SPEC_FIELDS.has(key), key).toBe(true);
    }
  });

  it("has a spec-valid name that matches its directory", () => {
    const name = stringField(fm, "name") ?? "";
    expect(name).toMatch(NAME);
    expect(name).toBe(basename(dir));
  });

  it("keeps description and compatibility within the spec and Claude Code limits", () => {
    const description = stringField(fm, "description") ?? "";
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    // Claude Code truncates description + when_to_use at 1,536 characters in the listing.
    expect(description.length + (stringField(fm, "when_to_use") ?? "").length).toBeLessThan(1536);
    expect(description).not.toMatch(/[<>]/);
    const compatibility = stringField(fm, "compatibility") ?? "";
    expect(compatibility.length).toBeGreaterThan(0);
    expect(compatibility.length).toBeLessThanOrEqual(500);
  });

  it("carries string metadata whose version tracks package.json", () => {
    const metadata = fm.fields["metadata"];
    expect(typeof metadata).toBe("object");
    expect(metadata).toEqual({ version: PKG_VERSION });
    expect(stringField(fm, "license")).toBe("MIT");
  });

  it("keeps the body small enough for progressive disclosure", () => {
    expect(fm.body.split("\n").length).toBeLessThan(500);
    // About 4 characters per token; the spec recommends under 5,000 tokens.
    expect(fm.body.length / 4).toBeLessThan(5000);
    // What we actually aim for: the body is one screen of rules, detail lives in references/.
    expect(fm.body.split("\n").length).toBeLessThan(100);
  });

  it("links only to reference files one level deep that exist and link nowhere further", () => {
    const links = markdownLinks(fm.body);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toMatch(/^references\/[a-z-]+\.md$/);
      expect(existsSync(join(ROOT, dir, link)), link).toBe(true);
    }
    for (const file of readdirSync(join(ROOT, dir, "references"))) {
      const text = read(`${dir}/references/${file}`);
      expect(markdownLinks(text), file).toEqual([]);
      expect(links, `${file} is referenced from SKILL.md`).toContain(`references/${file}`);
    }
  });

  it("runs the pinned local CLI with a format the CLI has (SEC-58)", () => {
    expect(fm.body).toContain("`npx --no -- wouldfail --format agent`");
    const format = OTHER_FLAGS.find((flag) => flag.name === "format");
    expect(format?.values).toContain("agent");
  });
});

describe("plugin skill and standalone skill stay in step", () => {
  it("the plugin body is a setup section plus the standalone body", () => {
    const standalone = skill(STANDALONE).body;
    const plugin = skill(PLUGIN_SKILL).body;
    const shared = standalone.slice(standalone.indexOf("## When to run"));
    expect(shared.length).toBeGreaterThan(500);
    expect(plugin.endsWith(shared)).toBe(true);
    expect(plugin).toContain("## Setup");
  });

  it("the reference files are byte-identical", () => {
    const names = readdirSync(join(ROOT, STANDALONE, "references")).sort();
    expect(readdirSync(join(ROOT, PLUGIN_SKILL, "references")).sort()).toEqual(names);
    for (const name of names) {
      expect(read(`${PLUGIN_SKILL}/references/${name}`), name).toBe(
        read(`${STANDALONE}/references/${name}`),
      );
    }
  });

  it("the equivalence claim example parses with the hook's claim pattern (03 §2.6)", () => {
    const example = read(`${STANDALONE}/references/rules.md`)
      .split("\n")
      .filter((line) => line.startsWith("wouldfail-equivalent:"));
    expect(example).toHaveLength(1);
    expect(example[0]).toMatch(CLAIM);
  });
});

describe("AGENTS.md block (TC-INI-012)", () => {
  const text = read("integrations/agents-md/AGENTS.md");
  const lines = text.trimEnd().split("\n");

  it("sits between exactly one pair of markers", () => {
    expect(lines[0]).toBe("<!-- wouldfail:start -->");
    expect(lines.at(-1)).toBe("<!-- wouldfail:end -->");
    expect(text.split("wouldfail:start").length).toBe(2);
    expect(text.split("wouldfail:end").length).toBe(2);
  });

  it("is short and names the pinned command and the claim line", () => {
    expect(Buffer.byteLength(text)).toBeLessThan(1500);
    expect(text).toContain("`npx --no -- wouldfail --format agent`");
    expect(text).toContain("wouldfail-equivalent: <id> - <reason>");
  });
});

describe("skill directories hold only what the spec expects", () => {
  it.each(SKILLS)("%s has SKILL.md and references/ only", (dir) => {
    expect(readdirSync(join(ROOT, dir)).sort()).toEqual(["SKILL.md", "references"]);
  });
});
