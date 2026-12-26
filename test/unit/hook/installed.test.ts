/**
 * N-PM-30 (premortem M15): a wouldfail Stop hook that ran here before and was removed from the
 * gitignored settings file, or cut to a timeout under 30 s, is named by `run` and `doctor`.
 * P8-W5: so is every other switch-off: `disableAllHooks`, a disabled plugin, the Codex hooks
 * feature flag, and a decoy entry in place of the real one.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../../src/cli/run-cli.ts";
import { nodeFs, nodeTreeFs } from "../../../src/core/fs-port.ts";
import {
  binaryIsProjects,
  codexHooksOff,
  hookSourceOf,
  installedNotices,
  parseInstalled,
  recordRun,
  wouldfailStopHooks,
} from "../../../src/core/installed.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
  dirs = [];
});

const settings = (timeout: number) =>
  JSON.stringify({
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: "${CLAUDE_PROJECT_DIR}/node_modules/.bin/wouldfail",
              args: ["hook", "claude"],
              timeout,
            },
          ],
        },
      ],
    },
  });

/** A project-local wouldfail package with npm's `.bin` link, as `npm i -D -E wouldfail` leaves it. */
function installPackage(root: string): void {
  mkdirSync(join(root, "node_modules", "wouldfail", "bin"), { recursive: true });
  writeFileSync(join(root, "node_modules", "wouldfail", "bin", "wouldfail.cjs"), "");
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  symlinkSync("../wouldfail/bin/wouldfail.cjs", join(root, "node_modules", ".bin", "wouldfail"));
}

const entry = (handler: Record<string, unknown>) =>
  JSON.stringify({ hooks: { Stop: [{ hooks: [handler] }] } });
const INIT_ENTRY = {
  type: "command",
  command: "${CLAUDE_PROJECT_DIR}/node_modules/.bin/wouldfail",
  args: ["hook", "claude"],
  timeout: 180,
  statusMessage: "wouldfail: checking whether your tests notice broken code",
};

describe("installed.json (N-PM-30)", () => {
  it("records each source that ran the hook and reads back only valid records", () => {
    const record = recordRun(parseInstalled(null), "claude-settings", 5);
    expect(parseInstalled(Buffer.from(JSON.stringify(record)))).toEqual(record);
    expect(parseInstalled(Buffer.from("{bad"))).toEqual({ version: 1, hooks: {} });
  });

  it("finds wouldfail Stop handlers and their timeouts", () => {
    expect(wouldfailStopHooks(settings(180))).toEqual([{ timeout: 180 }]);
    expect(wouldfailStopHooks('{"hooks":{"Stop":[{"hooks":[{"command":"echo ok"}]}]}}')).toEqual(
      [],
    );
    expect(wouldfailStopHooks("not json")).toEqual([]);
  });

  it("names a removed entry and a timeout under 30 s; says nothing when intact or never recorded", () => {
    const root = mkdtempSync(join(tmpdir(), "wf-installed-"));
    dirs.push(root);
    mkdirSync(join(root, ".claude"));
    installPackage(root);
    const record = recordRun(parseInstalled(null), "claude-settings", 1);
    writeFileSync(join(root, ".claude", "settings.local.json"), settings(180));
    expect(installedNotices(nodeFs, root, record)).toEqual([]);
    writeFileSync(join(root, ".claude", "settings.local.json"), settings(1));
    expect(installedNotices(nodeFs, root, record)[0]).toContain("timeout under 30 s");
    writeFileSync(join(root, ".claude", "settings.local.json"), "{}");
    expect(installedNotices(nodeFs, root, record)[0]).toContain(
      "no longer in .claude/settings.local.json",
    );
    expect(installedNotices(nodeFs, root, parseInstalled(null))).toEqual([]);
  });

  it("wouldfail doctor prints the notice", () => {
    const root = mkdtempSync(join(tmpdir(), "wf-installed-cli-"));
    dirs.push(root);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env: { PATH: process.env["PATH"], HOME: root } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-qm", "base");
    mkdirSync(join(root, ".git", "wouldfail"));
    writeFileSync(
      join(root, ".git", "wouldfail", "installed.json"),
      JSON.stringify(recordRun(parseInstalled(null), "claude-settings", 1)),
    );
    let stderr = "";
    const code = runCli(["doctor"], {
      stdout: () => undefined,
      stderr: (t) => {
        stderr += t;
      },
      cwd: root,
      env: { PATH: process.env["PATH"], HOME: root },
      fs: nodeTreeFs,
    });
    expect(code).toBe(0);
    expect(stderr).toContain(
      "wouldfail: notice: the wouldfail Stop hook that ran before is no longer in",
    );
  });
});

describe("switch-offs (P8-W5)", () => {
  const root = () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-switch-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".claude"));
    mkdirSync(join(dir, ".codex"));
    return dir;
  };

  it("disableAllHooks and a disabled plugin, in either Claude settings file, for the plugin source too", () => {
    const dir = root();
    const plugin = recordRun(parseInstalled(null), "claude-plugin", 1);
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ disableAllHooks: true }));
    expect(installedNotices(nodeFs, dir, plugin)).toEqual([
      '.claude/settings.json sets "disableAllHooks": true, so agent stops are not checked',
    ]);
    writeFileSync(
      join(dir, ".claude", "settings.local.json"),
      JSON.stringify({ enabledPlugins: { "wouldfail@wouldfail": false, "other@x": false } }),
    );
    const notices = installedNotices(nodeFs, dir, plugin);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain("disables the wouldfail plugin");
    expect(installedNotices(nodeFs, dir, parseInstalled(null))).toEqual([]);
  });

  it("a decoy entry is not the real one: both the decoy and the missing entry are named", () => {
    const dir = root();
    const record = recordRun(parseInstalled(null), "claude-settings", 1);
    const decoy = {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "true", args: ["wouldfail", "hook"] }] }],
      },
    };
    writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify(decoy));
    const notices = installedNotices(nodeFs, dir, record);
    expect(notices[0]).toContain("mentions wouldfail but is not the wouldfail hook entry");
    expect(notices[1]).toContain("no longer in");
    expect(wouldfailStopHooks(JSON.stringify(decoy))).toEqual([]);
    // The hook running from this source leaves out "gone", never the decoy.
    expect(installedNotices(nodeFs, dir, record, "claude-settings")).toEqual([notices[0]]);
    expect(hookSourceOf("claude", undefined)).toBe("claude-settings");
    expect(hookSourceOf("claude", "/plugins/wouldfail")).toBe("claude-plugin");
    expect(hookSourceOf("codex", "/plugins/wouldfail")).toBe("codex");
  });

  it("the Codex hooks feature flag, in each TOML spelling, only for a recorded Codex source", () => {
    expect(codexHooksOff("[features]\nhooks = false\n")).toBe(true);
    expect(codexHooksOff('[features]\n"hooks"=false # off\n')).toBe(true);
    expect(codexHooksOff("features.hooks = false\n")).toBe(true);
    expect(codexHooksOff("features = { hooks = false }\n")).toBe(true);
    expect(codexHooksOff("[features]\nhooks = true\n")).toBe(false);
    expect(codexHooksOff("[other]\nhooks = false\n")).toBe(false);
    expect(codexHooksOff("# [features]\n# hooks = false\n")).toBe(false);
    const dir = root();
    writeFileSync(join(dir, ".codex", "config.toml"), "[features]\nhooks = false\n");
    writeFileSync(
      join(dir, ".codex", "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "npx --no wouldfail hook codex" }] }],
        },
      }),
    );
    expect(installedNotices(nodeFs, dir, recordRun(parseInstalled(null), "codex", 1))).toEqual([
      ".codex/config.toml turns the Codex hooks feature off, so agent stops are not checked",
    ]);
    const claudeOnly = recordRun(parseInstalled(null), "claude-settings", 1);
    expect(installedNotices(nodeFs, dir, claudeOnly).join("\n")).not.toContain("Codex hooks");
  });
});

describe("delta m-D2: only the entry init writes, running this project's package", () => {
  const project = () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-entry-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".claude"));
    return dir;
  };
  const record = recordRun(parseInstalled(null), "claude-settings", 1);
  const noticesFor = (dir: string, handler: Record<string, unknown>) => {
    writeFileSync(join(dir, ".claude", "settings.local.json"), entry(handler));
    return installedNotices(nodeFs, dir, record);
  };

  it("the init entry over the project's own package: no notice", () => {
    const dir = project();
    installPackage(dir);
    expect(binaryIsProjects(nodeFs, dir)).toBe(true);
    expect(noticesFor(dir, INIT_ENTRY)).toEqual([]);
  });

  it.each([
    [
      "a fake path ending in node_modules/.bin/wouldfail",
      { command: "/tmp/fake/node_modules/.bin/wouldfail" },
    ],
    ["a relative path", { command: "node_modules/.bin/wouldfail" }],
    ['type "prompt"', { type: "prompt" }],
    ["async: true", { async: true }],
    ["an unknown key", { once: true }],
  ])("%s is a decoy", (_name, change) => {
    const dir = project();
    installPackage(dir);
    const notices = noticesFor(dir, { ...INIT_ENTRY, ...change });
    expect(notices[0]).toContain("is not the wouldfail hook entry");
    expect(notices[1]).toContain("no longer in");
  });

  it("an entry whose node_modules/.bin/wouldfail is missing says so, and that stops are not checked", () => {
    const missing = project();
    expect(noticesFor(missing, INIT_ENTRY)).toEqual([
      "the wouldfail Stop hook runs node_modules/.bin/wouldfail, which is missing, so agent stops are not checked; install the dependencies again",
    ]);
  });

  it("missing under Plug'n'Play: the linker fix, not a reinstall", () => {
    const pnp = project();
    writeFileSync(join(pnp, ".yarnrc.yml"), "nodeLinker: pnp\n");
    expect(noticesFor(pnp, INIT_ENTRY)).toEqual([
      "the wouldfail Stop hook runs node_modules/.bin/wouldfail, which is missing because this project installs with Plug'n'Play (Yarn's nodeLinker is pnp in .yarnrc.yml), so agent stops are not checked; set `nodeLinker: node-modules` in .yarnrc.yml, then run `yarn install`",
    ]);
  });

  it("an entry whose node_modules/.bin/wouldfail is another package's file is named", () => {
    const elsewhere = project();
    installPackage(elsewhere);
    rmSync(join(elsewhere, "node_modules", ".bin", "wouldfail"));
    writeFileSync(join(elsewhere, "node_modules", ".bin", "wouldfail"), "#!/bin/sh\nexit 0\n");
    expect(binaryIsProjects(nodeFs, elsewhere)).toBe(false);
    expect(noticesFor(elsewhere, INIT_ENTRY)).toEqual([
      "the wouldfail Stop hook runs node_modules/.bin/wouldfail, which is not this project's wouldfail package; see https://github.com/thatditsyboy/wouldfail#try-it for how to install it",
    ]);
    const shim = project();
    installPackage(shim);
    rmSync(join(shim, "node_modules", ".bin", "wouldfail"));
    writeFileSync(
      join(shim, "node_modules", ".bin", "wouldfail"),
      '#!/bin/sh\nexec node "$basedir/../wouldfail/bin/wouldfail.cjs" "$@"\n'.replace(
        "$basedir/..",
        "$basedir/../../node_modules",
      ),
    );
    expect(binaryIsProjects(nodeFs, shim)).toBe(true);
  });

  it.each([
    "[features]\nhooks = false",
    "[features]\ncodex_hooks = false",
    '[features]\n"codex_hooks" = false',
    "[features]\nhooks_enabled = false",
    "[features]\nenable_hooks = false",
    "features.codex_hooks = false",
    'features . "hooks" = false',
    "features = { codex_hooks = false }",
    "features = { other = true, hooks = false }",
    "[features.hooks]\nenabled = false",
    "[features]\ncodex_hooks = { enabled = false }",
    "[profiles.work.features]\ncodex_hooks = false",
  ])("Codex: %j turns hooks off", (toml) => {
    expect(codexHooksOff(toml)).toBe(true);
  });

  it.each([
    "[features]\ncodex_hooks = true",
    '[features]\nhooks = "false"',
    "[other]\ncodex_hooks = false",
    "codex_hooks = false",
    "[features]\nhooks_extra = false",
  ])("Codex: %j does not", (toml) => {
    expect(codexHooksOff(toml)).toBe(false);
  });
});
