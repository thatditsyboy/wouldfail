// `wouldfail init --agent` (03 §1.5, §1.7, R24, R-AG5, R-AG8, SEC-58, SEC-59, W-36, OQ-08, OQ-09,
// TC-INI-006..012, 024, 026, 027). The package manager child is faked; no test uses the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_NOTE } from "../../../src/cli/init/agent-files.ts";
import { ROADMAP_URL } from "../../../src/cli/init/agents.ts";
import { installArgv, planInstall } from "../../../src/cli/init/install.ts";
import { formatJson, isWouldfailHandler, mergeAgentsMd } from "../../../src/cli/init/merge.ts";
import { nodeFs } from "../../../src/core/fs-port.ts";
import { NO_DEFAULT_BRANCH, NO_DEFAULT_BRANCH_FIX } from "../../../src/core/hook-scope.ts";
import { VERSION } from "../../../src/core/version.ts";
import { FR103, FR103_BLOCK } from "../../harness/diagnostics.ts";
import { parseFrontmatter, stringField } from "../../harness/frontmatter.ts";
import { createFixture, type Fixture, repoFile } from "./init-fixture.ts";

// These cases are about a released version; init-unpublished.test.ts covers 0.0.0.
vi.mock("../../../src/core/version.ts", async (original) => ({
  ...(await original<typeof import("../../../src/core/version.ts")>()),
  VERSION: "0.1.0",
}));

const LOCAL = ".claude/settings.local.json";
const PROJECT = ".claude/settings.json";
const NPM_INSTALL = ["npm", "i", "-D", "-E", `wouldfail@${VERSION}`];
const SKILL_FILES = ["SKILL.md", "references/reading-the-output.md", "references/rules.md"];

let fx: Fixture;
beforeEach(() => {
  fx = createFixture();
  fx.write("package.json", '{ "name": "app" }\n');
  fx.write("package-lock.json", "{}\n");
});
afterEach(() => fx.cleanup());

type Handler = Record<string, unknown>;
function wouldfailHandlers(text: string | null): Handler[] {
  const parsed = JSON.parse(text ?? "{}") as { hooks?: Record<string, { hooks: Handler[] }[]> };
  return Object.values(parsed.hooks ?? {})
    .flat()
    .flatMap((group) => group.hooks)
    .filter((handler) => isWouldfailHandler(handler as never));
}

describe("TC-DST-014: --agent claude", () => {
  it("TC-INI-006 installs an exact devDependency first, then writes the Stop hook", () => {
    let writtenBeforeInstall: string | null = "unset";
    const result = fx.run(["init", "--agent", "claude"], {
      onInstall: () => {
        writtenBeforeInstall = fx.read(LOCAL);
      },
    });
    expect(result.code).toBe(0);
    expect(fx.calls).toEqual([{ argv: NPM_INSTALL, cwd: fx.root }]);
    expect(writtenBeforeInstall).toBeNull();
    // R-AG5: byte for byte the file in integrations/.
    expect(fx.read(LOCAL)).toBe(repoFile("integrations/claude-settings/settings.local.json"));
    const [handler] = wouldfailHandlers(fx.read(LOCAL));
    expect(handler).toEqual({
      type: "command",
      command: `${"$"}{CLAUDE_PROJECT_DIR}/node_modules/.bin/wouldfail`,
      args: ["hook", "claude"],
      timeout: 180,
      statusMessage: "wouldfail: checking whether your tests notice broken code",
    });
    expect(result.stdout).toContain(`created      ${LOCAL}`);
    expect(result.stdout).toContain(`Installing wouldfail@${VERSION}`);
    expect(result.stdout).toContain("Keep .claude/settings.local.json out of git");
  });

  it("TC-INI-007 merges beside other hooks, byte for byte, and stays idempotent over 3 runs", () => {
    const otherStop = [
      "      {",
      '        "matcher": "",',
      '        "hooks": [',
      "          {",
      '            "type": "command",',
      '            "command": "./scripts/notify.sh",',
      '            "args": ["done"]',
      "          }",
      "        ]",
      "      }",
    ].join("\n");
    const preTool = [
      '    "PreToolUse": [',
      "      {",
      '        "matcher": "Bash",',
      '        "hooks": [{ "type": "command", "command": "lint" }]',
      "      }",
      "    ]",
    ].join("\n");
    fx.write(
      LOCAL,
      `{\n  "permissions": {\n    "allow": ["Bash(npm test)"]\n  },\n  "hooks": {\n${preTool.replace('[{ "type": "command", "command": "lint" }]', '[\n          {\n            "type": "command",\n            "command": "lint"\n          }\n        ]')},\n    "Stop": [\n${otherStop}\n    ]\n  }\n}\n`,
    );
    const original = fx.read(LOCAL) ?? "";
    fx.run(["init", "--agent", "claude"]);
    const first = fx.read(LOCAL) ?? "";
    for (let i = 0; i < 2; i++) {
      const again = fx.run(["init", "--agent", "claude"]);
      expect(again.stdout).toContain(`unchanged    ${LOCAL}`);
      expect(fx.read(LOCAL)).toBe(first);
    }
    expect(wouldfailHandlers(first)).toHaveLength(1);
    // Everything before the closing of the Stop array is unchanged bytes.
    const keep = original.slice(0, original.indexOf(otherStop) + otherStop.length);
    expect(first.startsWith(keep)).toBe(true);
    const parsed = JSON.parse(first) as { permissions: unknown; hooks: Record<string, unknown[]> };
    expect(parsed.permissions).toEqual({ allow: ["Bash(npm test)"] });
    expect(parsed.hooks["PreToolUse"]).toHaveLength(1);
    expect(parsed.hooks["Stop"]).toHaveLength(2);
  });

  it("TC-INI-007 refuses a settings file it cannot merge without losing content", () => {
    fx.write(LOCAL, '{\n  // mine\n  "hooks": {}\n}\n');
    const result = fx.run(["init", "--agent", "claude"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain("not plain JSON");
    expect(fx.read(LOCAL)).toBe('{\n  // mine\n  "hooks": {}\n}\n');
    expect(fx.calls).toEqual([]);
  });

  it("TC-INI-008 by default never touches .claude/settings.json", () => {
    fx.write(PROJECT, '{"hooks":{"Stop":[]}}');
    const result = fx.run(["init", "--agent", "claude"]);
    expect(result.code).toBe(0);
    expect(fx.read(PROJECT)).toBe('{"hooks":{"Stop":[]}}');
    expect(wouldfailHandlers(fx.read(LOCAL))).toHaveLength(1);
  });

  it.each([
    [[] as string[], LOCAL],
    [["--project"], PROJECT],
  ])(
    "TC-SEC-064 %j: exec form, the project's pinned local binary, never npx or @latest",
    (extra, file) => {
      const result = fx.run(["init", "--agent", "claude", ...extra]);
      expect(result.code).toBe(0);
      // SEC-59: the gitignored file unless --project is asked for (with its warning).
      expect(fx.read(file === LOCAL ? PROJECT : LOCAL)).toBeNull();
      if (file === PROJECT) {
        expect(result.stderr).toContain("wouldfail: warning: .claude/settings.json is committed");
      }
      // SEC-58: the version installed is the exact one, as a devDependency.
      expect(fx.calls).toEqual([{ argv: NPM_INSTALL, cwd: fx.root }]);
      const [handler] = wouldfailHandlers(fx.read(file));
      // Exec form: a program and an argument array, no shell string to interpret.
      expect(handler?.["command"]).toBe(`${"$"}{CLAUDE_PROJECT_DIR}/node_modules/.bin/wouldfail`);
      expect(handler?.["args"]).toEqual(["hook", "claude"]);
      const written = fx.files().map((rel) => fx.read(rel) ?? "");
      for (const text of [...written, result.stdout, result.stderr]) {
        expect(text).not.toMatch(/@latest|npx (?!--no )\S*wouldfail|npx --yes/);
      }
      expect(fx.read(file)).not.toContain("npx");
    },
  );

  it("TC-RNG-034 (h): with no default branch, init says what the hook says (OQ-16, P8-12)", () => {
    const missing = fx.run(["init", "--agent", "claude"], { git: { current: "trunk" } });
    expect(missing.code).toBe(0);
    const line = `wouldfail: warning: ${NO_DEFAULT_BRANCH}, so the agent hook cannot check changes until one exists. Fix: ${NO_DEFAULT_BRANCH_FIX}`;
    expect(missing.stderr).toContain(line);
    expect(missing.stderr).toContain("`git fetch origin`");
    expect(missing.stderr).toContain("`git remote set-head origin --auto`");
    expect(missing.stdout).not.toMatch(/\bPASS\b/);
    // The hook's notice carries the same two sentences (evaluate.ts noDefaultNotice).
    for (const git of [
      { originHead: "refs/remotes/origin/main" },
      { refs: ["refs/remotes/origin/master"] },
      { refs: ["refs/heads/main"] },
    ]) {
      fx.cleanup();
      fx = createFixture();
      fx.write("package.json", '{ "name": "app" }\n');
      fx.write("package-lock.json", "{}\n");
      expect(fx.run(["init", "--agent", "claude"], { git }).stderr).not.toContain(
        NO_DEFAULT_BRANCH,
      );
    }
  });

  it("TC-INI-009 --project writes settings.json, warns and prints the exact JSON added", () => {
    const result = fx.run(["init", "--agent", "claude", "--project"]);
    expect(result.code).toBe(0);
    expect(fx.read(LOCAL)).toBeNull();
    expect(fx.read(PROJECT)).toBe(repoFile("integrations/claude-settings/settings.local.json"));
    expect(result.stderr).toContain("wouldfail: warning: .claude/settings.json is committed");
    expect(result.stderr).toContain("no trust prompt");
    const group = (JSON.parse(fx.read(PROJECT) ?? "") as { hooks: { Stop: unknown[] } }).hooks
      .Stop[0];
    const shown = formatJson(group as never)
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n");
    expect(result.stdout).toContain(`Added to "hooks.Stop" in ${PROJECT}:\n\n${shown}`);
  });

  it("R-AG8 warns when the plugin is enabled too, and about a second skill copy", () => {
    fx.write(PROJECT, '{ "enabledPlugins": { "wouldfail@wouldfail": true } }\n');
    const hookOnly = fx.run(["init", "--agent", "claude"]);
    expect(hookOnly.stderr).toContain("the wouldfail Claude Code plugin is enabled as well");
    expect(hookOnly.stderr).not.toContain("second copy");
    const withSkill = fx.run(["init", "--agent", "claude,skill"]);
    expect(withSkill.stderr).toContain("second copy");
    const clean = createFixture();
    try {
      expect(
        clean.run(["init", "--agent", "claude", "--no-install"], {
          git: { originHead: "refs/remotes/origin/main" },
        }).stderr,
      ).toBe("");
    } finally {
      clean.cleanup();
    }
  });
});

describe("TC-DST-014: --agent codex, skill, agents-md", () => {
  it("OD-3: --agent codex writes the Skill and AGENTS.md only; the Codex hook is v0.1.x", () => {
    const result = fx.run(["init", "--agent", "codex"]);
    expect(result.code).toBe(0);
    expect(fx.read(".codex/hooks.json")).toBeNull();
    expect(fx.files().some((f) => f.startsWith(".codex/") || f.startsWith(".claude/"))).toBe(false);
    for (const rel of SKILL_FILES) {
      expect(fx.read(`.agents/skills/wouldfail/${rel}`)).toBe(
        repoFile(`integrations/skill/wouldfail/${rel}`),
      );
    }
    expect(fx.read("AGENTS.md")).toBe(repoFile("integrations/agents-md/AGENTS.md"));
    expect(result.stdout).toContain(CODEX_NOTE);
    expect(result.stdout).not.toContain("/hooks");
    // The Skill and AGENTS.md run the local binary, so it is still installed, exactly pinned.
    expect(fx.calls).toEqual([{ argv: NPM_INSTALL, cwd: fx.root }]);
    // No hook, so no warning about the hook's default branch either.
    expect(result.stderr).not.toContain("agent hook cannot check");
    const again = fx.run(["init", "--agent", "codex"]);
    expect(again.stdout).toContain("unchanged    AGENTS.md");
  });

  it("TC-INI-011 writes the skill to .agents/skills, and to .claude/skills only with claude", () => {
    fx.run(["init", "--agent", "skill"]);
    for (const rel of SKILL_FILES) {
      expect(fx.read(`.agents/skills/wouldfail/${rel}`)).toBe(
        repoFile(`integrations/skill/wouldfail/${rel}`),
      );
    }
    expect(fx.files().some((f) => f.startsWith(".claude/"))).toBe(false);
    fx.run(["init", "--agent", "skill,claude"]);
    for (const rel of SKILL_FILES) {
      expect(fx.read(`.claude/skills/wouldfail/${rel}`)).toBe(
        repoFile(`integrations/skill/wouldfail/${rel}`),
      );
    }
    const skill = fx.read(".agents/skills/wouldfail/SKILL.md") ?? "";
    const fm = parseFrontmatter(skill);
    expect(stringField(fm, "name")).toBe("wouldfail");
    expect((stringField(fm, "description") ?? "").length).toBeLessThanOrEqual(1024);
    expect(skill.split("\n").length).toBeLessThan(500);
  });

  it("TC-INI-012 inserts the AGENTS.md block once and keeps other content", () => {
    const block = repoFile("integrations/agents-md/AGENTS.md");
    fx.write("AGENTS.md", "# Agents\n\nUse pnpm.\n");
    fx.run(["init", "--agent", "agents-md"]);
    const first = fx.read("AGENTS.md") ?? "";
    expect(first).toBe(`# Agents\n\nUse pnpm.\n\n${block}`);
    const again = fx.run(["init", "--agent", "agents-md"]);
    expect(again.stdout).toContain("unchanged    AGENTS.md");
    expect(fx.read("AGENTS.md")).toBe(first);
    expect(first.split("<!-- wouldfail:start -->")).toHaveLength(2);
    // A stale block is replaced in place; text around it is kept.
    const stale = "intro\n<!-- wouldfail:start -->\nold\n<!-- wouldfail:end -->\nfooter\n";
    const merged = mergeAgentsMd(stale, block);
    expect(merged).toEqual({
      kind: "write",
      text: `intro\n${block.trimEnd()}\nfooter\n`,
      added: null,
    });
    expect(mergeAgentsMd(null, block)).toEqual({ kind: "write", text: block, added: null });
  });

  it("TC-INI-012 refuses duplicate or unpaired markers and writes nothing", () => {
    fx.write("AGENTS.md", "<!-- wouldfail:start -->\nno end\n");
    const result = fx.run(["init", "--agent", "agents-md,claude"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("expected one pair in order");
    expect(fx.read(LOCAL)).toBeNull();
    expect(fx.calls).toEqual([]);
  });
});

describe("TC-DST-014: unshipped harnesses (W-36, OQ-08, OQ-09)", () => {
  it.each([
    ["copilot", "planned for v0.1.x"],
    ["gemini", "planned for v0.1.x"],
    ["grok-build", "planned for v0.1.x"],
    ["opencode", "planned for v0.1.x"],
    ["pi", "planned for v0.2"],
  ])("TC-INI-026 --agent %s exits 2 and writes nothing", (name, text) => {
    const result = fx.run(["init", "--agent", `claude,${name}`, "--github"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain(`--agent ${name}: ${text}`);
    expect(fx.files()).toEqual(["package-lock.json", "package.json"]);
    expect(fx.calls).toEqual([]);
  });

  it("TC-INI-026 --agent cursor: not supported yet, the roadmap link, no date", () => {
    const result = fx.run(["init", "--agent", "cursor"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("not supported yet");
    expect(result.stderr).toContain(ROADMAP_URL);
    expect(ROADMAP_URL).toBe("https://github.com/thatditsyboy/wouldfail#whats-next");
    expect(result.stderr).not.toMatch(/v0\.\d|20\d\d/);
  });

  it("TC-INI-026 unknown names list the valid ones", () => {
    const result = fx.run(["init", "--agent", "claud"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unknown agent "claud"');
    expect(result.stderr).toContain("claude, codex, skill, agents-md or all");
  });

  it("TC-INI-026 all = claude, codex (Skill and AGENTS.md), skill, agents-md only", () => {
    const result = fx.run(["init", "--agent", "all", "--dry-run"]);
    expect(result.code).toBe(0);
    const planned = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("  would create "))
      .map((line) => line.slice("  would create ".length).trim());
    expect(planned).toEqual([
      LOCAL,
      ...SKILL_FILES.map((rel) => `.agents/skills/wouldfail/${rel}`),
      ...SKILL_FILES.map((rel) => `.claude/skills/wouldfail/${rel}`),
      "AGENTS.md",
    ]);
    expect(fx.files()).toEqual(["package-lock.json", "package.json"]);
  });
});

describe("install (R24, SEC-58)", () => {
  it("TC-INI-027 --no-install writes files, prints the command and starts no child", () => {
    const result = fx.run(["init", "--agent", "claude", "--no-install"]);
    expect(result.code).toBe(0);
    expect(fx.calls).toEqual([]);
    expect(fx.read(LOCAL)).not.toBeNull();
    expect(result.stdout).toContain(`Not installed (--no-install)`);
    expect(result.stdout).toContain(NPM_INSTALL.join(" "));
  });

  it("TC-INI-027 without --no-install the package manager is the only non-git child", () => {
    fx.run(["init", "--agent", "all", "--github", "--badge", "--config"]);
    expect(fx.calls.map((call) => call.argv)).toEqual([NPM_INSTALL]);
  });

  it("TC-INI-019 --dry-run installs nothing and names the command", () => {
    const result = fx.run(["init", "--agent", "claude", "--dry-run"]);
    expect(fx.calls).toEqual([]);
    expect(fx.files()).toEqual(["package-lock.json", "package.json"]);
    expect(result.stdout).toContain(`Would run: ${NPM_INSTALL.join(" ")}`);
    expect(result.stdout).toContain(`${LOCAL}:\n  + {`);
  });

  it.each([
    ["pnpm-lock.yaml", ["pnpm", "add", "-D", "-E"]],
    ["yarn.lock", ["yarn", "add", "-D", "-E"]],
    ["bun.lock", ["bun", "add", "--dev", "--exact"]],
    ["bun.lockb", ["bun", "add", "--dev", "--exact"]],
    ["package-lock.json", ["npm", "i", "-D", "-E"]],
  ])("TC-INI-024 %s selects %j", (lockfile, prefix) => {
    const repo = createFixture();
    try {
      repo.write("package.json", "{}\n");
      repo.write(lockfile, "\n");
      const result = repo.run(["init", "--agent", "claude", "--dry-run"]);
      expect(result.stdout).toContain(
        `Would run: ${[...prefix, `wouldfail@${VERSION}`].join(" ")}`,
      );
    } finally {
      repo.cleanup();
    }
  });

  it("TC-INI-024 packageManager wins over lockfiles; pnpm workspaces add at the root", () => {
    fx.write("package.json", '{ "packageManager": "pnpm@10.0.0" }\n');
    fx.write("pnpm-workspace.yaml", "packages: []\n");
    expect(planInstall(nodeFs, fx.root, "1.2.3")?.argv).toEqual([
      "pnpm",
      "add",
      "-D",
      "-E",
      "-w",
      "wouldfail@1.2.3",
    ]);
    expect(installArgv("npm", "1.2.3")).toEqual(["npm", "i", "-D", "-E", "wouldfail@1.2.3"]);
  });

  it("skips the install when package.json already pins this exact version", () => {
    fx.write("package.json", `{ "devDependencies": { "wouldfail": "${VERSION}" } }\n`);
    const result = fx.run(["init", "--agent", "skill"]);
    expect(fx.calls).toEqual([]);
    expect(result.stdout).toContain(
      `wouldfail is already in package.json (devDependencies: "${VERSION}"); kept as it is, nothing installed.`,
    );
  });

  // Any spec already there is kept and nothing is installed (no registry call): a local
  // tarball, a link, a workspace package, or an older version the user chose.
  for (const [section, spec] of [
    ["devDependencies", "file:../wouldfail-0.0.0.tgz"],
    ["devDependencies", "0.0.1"],
    ["devDependencies", "link:../wouldfail"],
    ["devDependencies", "workspace:*"],
    ["dependencies", "^0.0.1"],
  ] as const) {
    it(`keeps an existing ${section} entry "${spec}" and installs nothing`, () => {
      const before = `{ "${section}": { "wouldfail": "${spec}" } }\n`;
      fx.write("package.json", before);
      const result = fx.run(["init", "--agent", "skill"]);
      expect(fx.calls).toEqual([]);
      expect(result.stdout).toContain(
        `wouldfail is already in package.json (${section}: "${spec}"); kept as it is, nothing installed.`,
      );
      expect(fx.read("package.json")).toBe(before);
    });
  }

  it("WF-E333: a Plug'n'Play project stops init before anything is written or installed", () => {
    fx.write(".yarnrc.yml", "nodeLinker: pnp\n");
    fx.write("package.json", '{ "name": "app", "devDependencies": { "vitest": "4.1.12" } }\n');
    const result = fx.run(["init", "--agent", "claude"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("WF-E333");
    expect(result.stderr).toContain("nothing was written");
    expect(result.stderr).toContain("nodeLinker: node-modules");
    expect(fx.calls).toEqual([]);
    expect(fx.read(LOCAL)).toBe(null);
  });

  it("WF-E333 is not raised by init for a root that declares no JS runner (Python, workspace root)", () => {
    // A pytest project in a Yarn 2+ repository where nobody installed the JS side.
    fx.write("package.json", '{ "name": "app", "packageManager": "yarn@4.19.0" }\n');
    fx.write("pyproject.toml", "[project]\nname = 'app'\n");
    const python = fx.run(["init", "--agent", "skill", "--no-install"]);
    expect(python.stderr).not.toContain("WF-E333");
    expect(python.code).toBe(0);
    // A workspace root with a .pnp.cjs whose runners live in its packages.
    fx.write(".pnp.cjs", "");
    fx.write("package.json", '{ "name": "root", "private": true, "workspaces": ["packages/*"] }\n');
    const workspace = fx.run(["init", "--agent", "skill", "--no-install"]);
    expect(workspace.stderr).not.toContain("WF-E333");
    expect(workspace.code).toBe(0);
  });

  for (const [form, files] of [
    [
      "a pytest project in a Yarn 2+ repo",
      {
        "package.json": '{ "name": "app", "packageManager": "yarn@4.19.0" }\n',
        "pyproject.toml": "[project]\nname = 'app'\n",
      },
    ],
    [
      "a workspace root with a .pnp.cjs",
      {
        "package.json": '{ "name": "root", "private": true, "workspaces": ["packages/*"] }\n',
        ".pnp.cjs": "",
      },
    ],
    [
      "a workspace root on Yarn 2+",
      {
        "package.json":
          '{ "name": "root", "private": true, "packageManager": "yarn@4.19.0", "workspaces": ["packages/*"] }\n',
      },
    ],
  ] as const) {
    it(`WF-E333: ${form} with --agent claude stops, with no file changed; without --agent it goes on`, () => {
      for (const [name, text] of Object.entries(files)) {
        fx.write(name, text);
      }
      const before = fx.read("package.json");
      const hook = fx.run(["init", "--agent", "claude", "--no-install"]);
      expect(hook.code).toBe(3);
      expect(hook.stderr).toContain("WF-E333");
      expect(hook.stderr).toContain("the agent hook would run node_modules/.bin/wouldfail");
      expect(hook.stderr).toContain("or run `wouldfail init` without `--agent`");
      expect(fx.read(LOCAL)).toBe(null);
      expect(fx.read("package.json")).toBe(before);
      expect(fx.calls).toEqual([]);
      const plain = fx.run(["init", "--config"]);
      expect(plain.code).toBe(0);
      expect(plain.stderr).not.toContain("WF-E333");
    });
  }

  it("--no-install with npm and no node_modules yet still writes the hook", () => {
    const result = fx.run(["init", "--agent", "claude", "--no-install"]);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("WF-E333");
    expect(fx.read(LOCAL)).not.toBe(null);
  });

  it("no package.json: no install, guidance printed", () => {
    const repo = createFixture();
    try {
      const result = repo.run(["init", "--agent", "agents-md"]);
      expect(result.code).toBe(0);
      expect(repo.calls).toEqual([]);
      expect(result.stdout).toContain("No package.json at the repository root");
    } finally {
      repo.cleanup();
    }
  });

  it("a failed install exits 2 and writes nothing", () => {
    const result = fx.run(["init", "--agent", "claude", "--github"], { installStatus: 1 });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(FR103_BLOCK);
    expect(result.stderr).toContain("exited 1; nothing was written");
    expect(result.stderr).toContain("--no-install");
    expect(fx.files()).toEqual(["package-lock.json", "package.json"]);
  });
});

describe("hook file merging", () => {
  it("formatJson reproduces the integrations/ hook files byte for byte", () => {
    for (const rel of [
      "integrations/claude-settings/settings.local.json",
      "integrations/codex/hooks.json",
    ]) {
      const text = repoFile(rel);
      expect(`${formatJson(JSON.parse(text) as never)}\n`).toBe(text);
    }
  });

  it("recognises wouldfail handlers in exec and shell form only", () => {
    expect(isWouldfailHandler({ command: "npx --no wouldfail hook codex" })).toBe(true);
    expect(
      isWouldfailHandler({ command: "/x/node_modules/.bin/wouldfail", args: ["hook", "claude"] }),
    ).toBe(true);
    expect(isWouldfailHandler({ command: "wouldfail", args: ["--format", "agent"] })).toBe(false);
    expect(isWouldfailHandler({ command: "echo wouldfail" })).toBe(false);
    expect(isWouldfailHandler("wouldfail hook claude")).toBe(false);
  });
});
