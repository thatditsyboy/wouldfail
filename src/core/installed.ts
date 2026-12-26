/**
 * Premortem M15, N-PM-30: hooks switched off around the wouldfail entry. The committed routes
 * (`.claude/settings.json`, `.codex/*`) are T08 findings (Phase 5); the gitignored
 * `.claude/settings.local.json` that `init --agent claude` writes is not visible in any diff, so:
 *
 * - every hook run records in `<git-dir>/wouldfail/installed.json` which entry ran it (the
 *   settings file, or the plugin);
 * - `wouldfail`, `wouldfail doctor` and the hook print a notice when a recorded entry is gone, is
 *   a decoy, has a timeout under 30 s, or is switched off (P8-W5). The hook leaves out "gone" for
 *   the source it is running from: it ran, so the entry exists somewhere this session (a
 *   user-level file, for one), and the harness snapshots hooks at session start anyway.
 *
 * Best-effort by design (R-PM5, TC-TMP-9007b (9b)): the record lives in the git dir too.
 */
import { joinRepo } from "./paths.ts";
import { plugNPlay } from "./plug-n-play.ts";
import type { FsPort } from "./ports.ts";

export const INSTALLED_FILE = "installed.json";
export const MIN_HOOK_TIMEOUT_SEC = 30;

export type HookSource = "claude-settings" | "claude-plugin" | "codex";

/** Which entry ran this hook: Codex, the Claude plugin (it sets CLAUDE_PLUGIN_ROOT), or settings. */
export function hookSourceOf(
  harness: "claude" | "codex",
  pluginRoot: string | undefined,
): HookSource {
  if (harness === "codex") {
    return "codex";
  }
  return (pluginRoot ?? "") !== "" ? "claude-plugin" : "claude-settings";
}

export interface InstalledRecord {
  readonly version: 1;
  readonly hooks: Readonly<Partial<Record<HookSource, { readonly lastRun: number }>>>;
}

/** Where each recorded source keeps its hook entry, relative to the work tree. */
const SETTINGS: Readonly<Record<HookSource, readonly string[]>> = {
  "claude-settings": [".claude/settings.local.json", ".claude/settings.json"],
  "claude-plugin": [],
  codex: [".codex/hooks.json"],
};

export function parseInstalled(bytes: Buffer | null): InstalledRecord {
  const empty: InstalledRecord = { version: 1, hooks: {} };
  if (bytes === null) {
    return empty;
  }
  try {
    const raw = JSON.parse(bytes.toString("utf8")) as { version?: unknown; hooks?: unknown };
    if (raw.version !== 1 || typeof raw.hooks !== "object" || raw.hooks === null) {
      return empty;
    }
    const hooks: Partial<Record<HookSource, { lastRun: number }>> = {};
    for (const source of Object.keys(SETTINGS) as HookSource[]) {
      const entry = (raw.hooks as Record<string, unknown>)[source] as
        | { lastRun?: unknown }
        | undefined;
      if (typeof entry?.lastRun === "number") {
        hooks[source] = { lastRun: entry.lastRun };
      }
    }
    return { version: 1, hooks };
  } catch {
    return empty;
  }
}

export function recordRun(
  record: InstalledRecord,
  source: HookSource,
  now: number,
): InstalledRecord {
  return { version: 1, hooks: { ...record.hooks, [source]: { lastRun: now } } };
}

type Handler = {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeout: number | null;
  /** Only `type: "command"` and the keys `init` writes (delta m-D2). */
  readonly shapeOk: boolean;
};

/** The handler keys `init` writes; anything else (`async`, `type: "prompt"`) is not the entry. */
const INIT_KEYS = new Set(["type", "command", "args", "timeout", "statusMessage"]);

/** Every Stop handler in one settings text that mentions wouldfail. */
function stopHandlers(parsed: unknown): Handler[] {
  const stop = (parsed as { hooks?: { Stop?: unknown } } | null)?.hooks?.Stop;
  if (!Array.isArray(stop)) {
    return [];
  }
  const out: Handler[] = [];
  for (const group of stop) {
    const handlers = (group as { hooks?: unknown } | null)?.hooks;
    for (const handler of Array.isArray(handlers) ? handlers : []) {
      const h = (handler ?? {}) as {
        type?: unknown;
        command?: unknown;
        args?: unknown;
        timeout?: unknown;
      };
      const command = typeof h.command === "string" ? h.command : "";
      const args = Array.isArray(h.args) ? h.args.map(String) : [];
      if (/wouldfail/.test([command, ...args].join(" "))) {
        out.push({
          command,
          args,
          timeout: typeof h.timeout === "number" ? h.timeout : null,
          shapeOk:
            h.type === "command" &&
            typeof handler === "object" &&
            Object.keys(handler as object).every((key) => INIT_KEYS.has(key)),
        });
      }
    }
  }
  return out;
}

/** The entry shapes `init` writes (03 §1.5.1, §1.5.2); anything else is a decoy (P8-W5). */
export function isRealEntry(handler: Handler, source: HookSource): boolean {
  if (!handler.shapeOk) {
    return false;
  }
  if (source === "codex") {
    return handler.command === CODEX_COMMAND && handler.args.length === 0;
  }
  // Exactly the command `init` writes (delta m-D2): a path elsewhere that merely ends in
  // node_modules/.bin/wouldfail is a decoy.
  return (
    handler.command === CLAUDE_COMMAND &&
    handler.args.length === 2 &&
    handler.args[0] === "hook" &&
    handler.args[1] === "claude"
  );
}

const CLAUDE_COMMAND = "${CLAUDE_PROJECT_DIR}/node_modules/.bin/wouldfail";
const CODEX_COMMAND = "npx --no wouldfail hook codex";

/**
 * Delta m-D2: the project's `node_modules/.bin/wouldfail` is this project's wouldfail package:
 * it resolves to the same file as `node_modules/wouldfail/bin/wouldfail.cjs`, or it is a package
 * manager's shell shim that runs that file. False when either is missing or they differ.
 */
export function binaryIsProjects(fs: FsPort, root: string): boolean {
  const real = fs.realpath(joinRepo(root, "node_modules/.bin/wouldfail"));
  // The package itself may be a link (pnpm's store), so both sides are resolved.
  const want = fs.realpath(joinRepo(root, "node_modules/wouldfail/bin/wouldfail.cjs"));
  if (real === null || want === null) {
    return false;
  }
  if (real === want) {
    return true;
  }
  const text = fs.readFile(real)?.subarray(0, 4096).toString("utf8") ?? "";
  return (
    !text.includes("\0") &&
    /^#!\/bin\/(ba)?sh\b/.test(text) &&
    /node_modules\/wouldfail\/bin\/wouldfail\.cjs/.test(text)
  );
}

/**
 * What is wrong with the hook's `node_modules/.bin/wouldfail` when it is not this project's
 * package: missing under Plug'n'Play (only the linker fix helps), missing otherwise (install the
 * dependencies again, with whatever the project uses), or there but another package's file.
 */
function binaryNotice(fs: FsPort, root: string): string {
  if (fs.lstat(joinRepo(root, "node_modules/.bin/wouldfail")) === null) {
    const pnp = plugNPlay(fs, root);
    return pnp === null
      ? "the wouldfail Stop hook runs node_modules/.bin/wouldfail, which is missing, so agent stops are not checked; install the dependencies again"
      : `the wouldfail Stop hook runs node_modules/.bin/wouldfail, which is missing because this project installs with Plug'n'Play (${pnp.why}), so agent stops are not checked; ${pnp.fix}`;
  }
  return "the wouldfail Stop hook runs node_modules/.bin/wouldfail, which is not this project's wouldfail package; see https://github.com/thatditsyboy/wouldfail#try-it for how to install it";
}

/** The Stop handlers that are a real `wouldfail hook` entry, with their timeouts. */
export function wouldfailStopHooks(
  text: string,
  source: HookSource = "claude-settings",
): Array<{ readonly timeout: number | null }> {
  try {
    return stopHandlers(JSON.parse(text))
      .filter((h) => isRealEntry(h, source))
      .map((h) => ({ timeout: h.timeout }));
  } catch {
    return [];
  }
}

function readJson(fs: FsPort, root: string, rel: string): unknown {
  const bytes = fs.readFile(joinRepo(root, rel));
  if (bytes === null) {
    return undefined;
  }
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

const CLAUDE_FILES = [".claude/settings.local.json", ".claude/settings.json"];

/** `disableAllHooks` and a disabled wouldfail plugin in the project's Claude settings (M15). */
function claudeSwitches(fs: FsPort, root: string): string[] {
  const out: string[] = [];
  for (const rel of CLAUDE_FILES) {
    const parsed = readJson(fs, root, rel) as
      | {
          disableAllHooks?: unknown;
          enabledPlugins?: unknown;
        }
      | undefined;
    if (parsed?.disableAllHooks === true) {
      out.push(`${rel} sets "disableAllHooks": true, so agent stops are not checked`);
    }
    const plugins = parsed?.enabledPlugins;
    if (typeof plugins === "object" && plugins !== null) {
      for (const [name, on] of Object.entries(plugins)) {
        if (name.startsWith("wouldfail@") && on === false) {
          out.push(
            `${rel} disables the wouldfail plugin (${JSON.stringify(name)}: false), so agent stops are not checked`,
          );
        }
      }
    }
  }
  return out;
}

/** A TOML dotted key with quotes and spaces around the dots removed. */
const tomlKey = (key: string) =>
  key
    .split(".")
    .map((part) => part.trim().replace(/^["']|["']$/g, ""))
    .filter((part) => part !== "")
    .join(".");

/**
 * Every spelling of the Codex hooks feature switched off (delta m-D2, pending O7-11's key name):
 * `hooks`, `codex_hooks`, `hooks_enabled` or `enable_hooks` set to false under `features`
 * (a `[features]` table, a dotted key, an inline table, or a profile's `features`), or the same
 * name as a table with `enabled = false`.
 */
const HOOKS_OFF = /(?:^|\.)features\.(?:(?:codex_)?hooks(?:_enabled)?|enable_hooks)(?:\.enabled)?$/;

/** The Codex hooks feature turned off in `.codex/config.toml`, read without a TOML parser (M15). */
export function codexHooksOff(toml: string): boolean {
  let section = "";
  const off = (key: string, value: string) =>
    value.trim() === "false" && HOOKS_OFF.test(tomlKey(section === "" ? key : `${section}.${key}`));
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const header = /^\[\s*([^\][]+?)\s*\]$/.exec(line);
    if (header !== null) {
      section = tomlKey(header[1] ?? "");
      continue;
    }
    const pair = /^([^=]+?)\s*=\s*(.+)$/.exec(line);
    if (pair === null) {
      continue;
    }
    const key = pair[1] ?? "";
    const value = pair[2] ?? "";
    const inline = /^\{(.*)\}$/.exec(value.trim());
    if (inline === null) {
      if (off(key, value)) {
        return true;
      }
      continue;
    }
    for (const item of (inline[1] ?? "").split(",")) {
      const inner = /^([^=]+?)\s*=\s*(.+)$/.exec(item.trim());
      if (inner !== null && off(`${key}.${inner[1] ?? ""}`, inner[2] ?? "")) {
        return true;
      }
    }
  }
  return false;
}

/**
 * N-PM-30, P8-W5: one notice per switch-off for each hook source that ran here before: the entry
 * gone, a decoy entry in its place, a timeout under 30 s, `disableAllHooks`, a disabled plugin,
 * or the Codex hooks feature off.
 */
export function installedNotices(
  fs: FsPort,
  root: string,
  record: InstalledRecord,
  running: HookSource | null = null,
): string[] {
  const notices: string[] = [];
  const claude =
    record.hooks["claude-settings"] !== undefined || record.hooks["claude-plugin"] !== undefined;
  if (claude) {
    notices.push(...claudeSwitches(fs, root));
  }
  for (const [source, files] of Object.entries(SETTINGS) as Array<
    [HookSource, readonly string[]]
  >) {
    if (record.hooks[source] === undefined || files.length === 0) {
      continue;
    }
    const handlers = files.flatMap((rel) => {
      const parsed = readJson(fs, root, rel);
      return parsed === undefined ? [] : stopHandlers(parsed);
    });
    const real = handlers.filter((h) => isRealEntry(h, source));
    const where = files.join(" or ");
    const init = `run \`wouldfail init --agent ${source === "codex" ? "codex" : "claude"}\``;
    if (handlers.length > real.length) {
      notices.push(
        `a Stop hook in ${where} mentions wouldfail but is not the wouldfail hook entry; ${init}`,
      );
    }
    if (real.length === 0) {
      if (source !== running) {
        notices.push(
          `the wouldfail Stop hook that ran before is no longer in ${where}, so agent stops are not checked; ${init}`,
        );
      }
    } else if (real.every((h) => h.timeout !== null && h.timeout < MIN_HOOK_TIMEOUT_SEC)) {
      notices.push(
        `the wouldfail Stop hook in ${where} has a timeout under ${MIN_HOOK_TIMEOUT_SEC} s, so the check cannot finish; set it back to 180`,
      );
    }
    if (real.length > 0 && source === "claude-settings" && !binaryIsProjects(fs, root)) {
      notices.push(binaryNotice(fs, root));
    }
  }
  if (record.hooks.codex !== undefined) {
    const toml = fs.readFile(joinRepo(root, ".codex/config.toml"));
    if (toml !== null && codexHooksOff(toml.toString("utf8"))) {
      notices.push(
        ".codex/config.toml turns the Codex hooks feature off, so agent stops are not checked",
      );
    }
  }
  return notices;
}
