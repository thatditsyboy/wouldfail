// Static checks for the Claude Code plugin manifest and every hook template we ship
// (03 §1.5.1, §1.5.2, 03b §3.1, TC-DST-008, TC-HK-037, TC-INI-006, TC-INI-010, TC-INI-017,
// SEC-58, M7 / R-WD2). Field sets are from the docs listed in docs/agents/sources.md.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOOK_ARGS } from "../../../integrations/claude-plugin/scripts/hook.mjs";
import { allFlags } from "../../../src/cli/flags.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const readJson = (rel: string) => JSON.parse(read(rel)) as Record<string, unknown>;
const PKG = readJson("package.json") as { version: string; license: string; author: string };
const PLUGIN = "integrations/claude-plugin";

type Handler = Readonly<Record<string, unknown>>;

/** A `${NAME}` placeholder that Claude Code substitutes, spelled without a template literal. */
const harnessVar = (name: string) => ["$", "{", name, "}"].join("");

/** Every command handler under hooks.<event>[].hooks[] in a hooks file or settings object. */
function handlers(config: Record<string, unknown>): Map<string, Handler[]> {
  const byEvent = new Map<string, Handler[]>();
  const events = config["hooks"] as Record<string, { hooks: Handler[] }[]>;
  for (const [event, groups] of Object.entries(events)) {
    byEvent.set(
      event,
      groups.flatMap((group) => group.hooks),
    );
  }
  return byEvent;
}

function only(config: Record<string, unknown>): Handler {
  const all = [...handlers(config).values()].flat();
  expect(all).toHaveLength(1);
  return all[0] as Handler;
}

/** The argv a handler runs: exec form (`command` + `args`) or a constant shell string. */
function argv(handler: Handler): string[] {
  const args = handler["args"];
  if (Array.isArray(args)) {
    return [handler["command"] as string, ...(args as string[])];
  }
  return (handler["command"] as string).split(" ");
}

/**
 * M7 / R-WD2: after `hook <harness>` nothing may follow, so no range, config path or policy flag
 * can be forwarded from a file the agent can edit. Returns the problems found.
 */
function forwardedPolicy(tokens: readonly string[], harness: string): string[] {
  const at = tokens.indexOf("hook");
  if (at === -1) {
    return ["no `hook` subcommand"];
  }
  const rest = tokens.slice(at);
  const problems: string[] = [];
  if (JSON.stringify(rest) !== JSON.stringify(["hook", harness])) {
    problems.push(`extra arguments after hook: ${JSON.stringify(rest.slice(2))}`);
  }
  const flagNames = new Set(allFlags().map((flag) => `--${flag.name}`));
  for (const token of tokens) {
    if (flagNames.has(token.split("=")[0] as string)) {
      problems.push(`wouldfail flag ${token}`);
    }
  }
  return problems;
}

function filesUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((rel) => statSync(join(ROOT, dir, rel)).isFile())
    .map((rel) => relative(ROOT, join(ROOT, dir, rel)))
    .sort();
}

describe("plugin manifest (TC-DST-008)", () => {
  const manifest = readJson(`${PLUGIN}/.claude-plugin/plugin.json`);

  it("uses a kebab-case name that is not reserved", () => {
    expect(manifest["name"]).toBe("wouldfail");
    expect(manifest["name"]).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(manifest["name"]).not.toMatch(/^(claude|anthropic|anthropics|cc-plugin)(-|$)/);
  });

  it("uses only fields every supported Claude Code version accepts", () => {
    // `displayName`, `engines`, `userConfig.options` and the directory fields need recent
    // versions; older ones reject or warn on them (plugins-reference).
    const conservative = [
      "name",
      "version",
      "description",
      "author",
      "homepage",
      "repository",
      "license",
      "keywords",
    ];
    for (const key of Object.keys(manifest)) {
      expect(conservative, key).toContain(key);
    }
  });

  it("matches package.json and carries no userConfig (proposed ruling R-AG1)", () => {
    expect(manifest["version"]).toBe(PKG.version);
    expect(manifest["license"]).toBe(PKG.license);
    expect(manifest["author"]).toEqual({ name: PKG.author });
    expect(new URL(manifest["homepage"] as string).protocol).toBe("https:");
    expect(manifest).not.toHaveProperty("userConfig");
  });

  it("contains only the manifest, the Stop hook, its launcher and the check skill", () => {
    expect(filesUnder(PLUGIN)).toEqual(
      [
        `${PLUGIN}/.claude-plugin/plugin.json`,
        `${PLUGIN}/README.md`,
        `${PLUGIN}/hooks/hooks.json`,
        `${PLUGIN}/scripts/hook.mjs`,
        `${PLUGIN}/skills/check/SKILL.md`,
        `${PLUGIN}/skills/check/references/reading-the-output.md`,
        `${PLUGIN}/skills/check/references/rules.md`,
      ].sort(),
    );
  });
});

describe("Claude Code hook entries", () => {
  const plugin = readJson(`${PLUGIN}/hooks/hooks.json`);
  const settings = readJson("integrations/claude-settings/settings.local.json");
  const claudeHandlerFields = ["type", "command", "args", "timeout", "statusMessage"];

  it("plugin hooks file: wrapped event map, Stop only, exec form into the bundled launcher", () => {
    expect(Object.keys(plugin).sort()).toEqual(["description", "hooks"]);
    expect([...handlers(plugin).keys()]).toEqual(["Stop"]);
    const handler = only(plugin);
    expect(handler["command"]).toBe("node");
    expect(handler["args"]).toEqual([`${harnessVar("CLAUDE_PLUGIN_ROOT")}/scripts/hook.mjs`]);
    expect(statSync(join(ROOT, PLUGIN, "scripts/hook.mjs")).isFile()).toBe(true);
  });

  it("settings entry (init --agent claude): exec form, the project's own binary", () => {
    expect(Object.keys(settings)).toEqual(["hooks"]);
    expect([...handlers(settings).keys()]).toEqual(["Stop"]);
    const handler = only(settings);
    expect(handler["command"]).toBe(
      `${harnessVar("CLAUDE_PROJECT_DIR")}/node_modules/.bin/wouldfail`,
    );
    expect(handler["args"]).toEqual(["hook", "claude"]);
  });

  it.each([
    ["plugin", plugin],
    ["settings", settings],
  ])("%s handler: known fields, timeout 180, never onFailure or async (03 A2, A6)", (_, cfg) => {
    const handler = only(cfg);
    for (const key of Object.keys(handler)) {
      expect(claudeHandlerFields, key).toContain(key);
    }
    expect(handler["type"]).toBe("command");
    expect(handler["timeout"]).toBe(180);
    expect(typeof handler["statusMessage"]).toBe("string");
  });
});

describe("Codex hook template (TC-INI-010)", () => {
  const codex = readJson("integrations/codex/hooks.json");

  it("is a Stop command hook running the pinned local binary, timeout 180", () => {
    expect(Object.keys(codex).sort()).toEqual(["description", "hooks"]);
    expect([...handlers(codex).keys()]).toEqual(["Stop"]);
    const handler = only(codex);
    for (const key of Object.keys(handler)) {
      expect(["type", "command", "timeout", "statusMessage"], key).toContain(key);
    }
    expect(handler["type"]).toBe("command");
    expect(handler["command"]).toBe("npx --no wouldfail hook codex");
    expect(handler["timeout"]).toBe(180);
  });
});

describe("no policy flag is forwarded from a hook entry (M7, R-WD2)", () => {
  it("every shipped entry ends at `hook <harness>`", () => {
    const settings = only(readJson("integrations/claude-settings/settings.local.json"));
    const codex = only(readJson("integrations/codex/hooks.json"));
    expect(forwardedPolicy(argv(settings), "claude")).toEqual([]);
    expect(forwardedPolicy(argv(codex), "codex")).toEqual([]);
    // The plugin passes only the launcher path; the launcher adds exactly `hook claude`.
    const plugin = only(readJson(`${PLUGIN}/hooks/hooks.json`));
    expect(argv(plugin)).toHaveLength(2);
    expect(forwardedPolicy(["wouldfail", ...HOOK_ARGS], "claude")).toEqual([]);
  });

  it("the check itself catches ranges, config paths and policy flags", () => {
    expect(forwardedPolicy(["wouldfail", "hook", "claude", "main...HEAD"], "claude")).toHaveLength(
      1,
    );
    expect(
      forwardedPolicy(["wouldfail", "--config", "x.json", "hook", "claude"], "claude"),
    ).toEqual(["wouldfail flag --config"]);
    expect(
      forwardedPolicy(["wouldfail", "hook", "claude", "--fail-below=0"], "claude"),
    ).toHaveLength(2);
    expect(forwardedPolicy(["wouldfail", "--policy-from", "HEAD"], "claude")).toContain(
      "no `hook` subcommand",
    );
  });
});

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

describe("pinned binary in every shipped text (SEC-58, TC-INI-017)", () => {
  it("never names an unpinned npx wouldfail or @latest", () => {
    const files = filesUnder("integrations");
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = read(file);
      expect(text, file).not.toMatch(/@latest\b/);
      expect(unpinnedNpx(text), file).toEqual([]);
    }
  });

  it("the linter itself flags the unpinned forms", () => {
    expect(unpinnedNpx("run `npx wouldfail --demo`")).toHaveLength(1);
    expect(unpinnedNpx("npx -y wouldfail hook claude")).toHaveLength(1);
    expect(unpinnedNpx("npx wouldfail@^0.1.0")).toHaveLength(1);
    expect(unpinnedNpx("npx --no wouldfail hook codex; npx wouldfail@0.1.0")).toEqual([]);
  });
});
