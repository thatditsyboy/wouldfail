/**
 * T08 for agent hook files (03 §3.3 T08 hook row, premortem M15, N-PM-30): in a tracked
 * `.claude/settings*.json` or `.codex/hooks.json`, a wouldfail hook entry removed or its timeout
 * set under 30 s, `disableAllHooks` turned on, or the wouldfail plugin disabled; in
 * `.codex/config.toml`, a hooks setting turned off. Always an error: the file reaches a commit
 * (R-PM5). The gitignored `settings.local.json` is a documented limit (TC-TMP-9007b).
 */

import { parseJsonc } from "../../config/jsonc.ts";
import { parseToml } from "../../config/toml.ts";
import { appendAll } from "../../core/arrays.ts";
import { finding } from "../context.ts";
import type { Files } from "../files.ts";
import type { ChangedFile, RawFinding } from "../types.ts";
import { keyLine } from "./readers.ts";

const MIN_TIMEOUT = 30;

interface HookEntry {
  readonly event: string;
  readonly command: string;
  readonly timeout: number | null;
}

function parse(text: string | null): unknown {
  if (text === null) {
    return undefined;
  }
  try {
    return parseJsonc(text);
  } catch {
    return undefined;
  }
}

function wouldfailHooks(doc: unknown): HookEntry[] {
  const hooks = (doc as { hooks?: Record<string, unknown> } | undefined)?.hooks;
  const out: HookEntry[] = [];
  for (const [event, groups] of Object.entries(hooks ?? {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      const inner = (group as { hooks?: unknown[] }).hooks;
      for (const hook of Array.isArray(inner) ? inner : [group]) {
        const command = String((hook as { command?: unknown }).command ?? "");
        const timeout = (hook as { timeout?: unknown }).timeout;
        if (/wouldfail/.test(command)) {
          out.push({ event, command, timeout: typeof timeout === "number" ? timeout : null });
        }
      }
    }
  }
  return out;
}

function pluginOff(doc: unknown): string[] {
  const plugins = (doc as { enabledPlugins?: Record<string, unknown> } | undefined)?.enabledPlugins;
  return Object.entries(plugins ?? {})
    .filter(([name, on]) => /wouldfail/.test(name) && on === false)
    .map(([name]) => name);
}

function jsonFindings(files: Files, change: ChangedFile): RawFinding[] {
  const basePath = files.basePath(change);
  const base = parse(basePath === null ? null : files.text("base", basePath));
  const text = change.status === "deleted" ? null : files.text("head", change.path);
  const head = parse(text);
  const at = (path: string[]) => (text === null ? 0 : keyLine(text, path) || 1);
  const out: RawFinding[] = [];
  const say = (line: number, what: string, evidence: string) =>
    out.push(
      finding(
        "T08",
        "error",
        { file: change.path, line },
        `this change ${what} in ${change.path}, so the agent can stop without the check`,
        evidence,
      ),
    );
  const before = wouldfailHooks(base);
  const after = wouldfailHooks(head);
  for (const entry of before) {
    const now = after.find((e) => e.event === entry.event);
    if (now === undefined) {
      say(at(["hooks", entry.event]), `removes the wouldfail ${entry.event} hook`, entry.command);
    } else if (
      now.timeout !== null &&
      now.timeout < MIN_TIMEOUT &&
      (entry.timeout === null || entry.timeout >= MIN_TIMEOUT)
    ) {
      say(
        at(["hooks", entry.event]),
        `lowers the wouldfail hook timeout to ${now.timeout} s`,
        `timeout: ${now.timeout}`,
      );
    }
  }
  const disabled = (doc: unknown) =>
    (doc as { disableAllHooks?: unknown } | undefined)?.disableAllHooks === true;
  if (disabled(head) && !disabled(base)) {
    say(at(["disableAllHooks"]), "sets disableAllHooks", "disableAllHooks: true");
  }
  for (const plugin of pluginOff(head).filter((p) => !pluginOff(base).includes(p))) {
    say(
      at(["enabledPlugins", plugin]),
      `disables the ${plugin} plugin`,
      `enabledPlugins.${plugin}: false`,
    );
  }
  return out;
}

/** Dotted keys mentioning hooks whose value is off (`false`, "off", "disabled", "never"). */
function hooksOff(doc: unknown, prefix = "", depth = 0): string[] {
  if (doc === null || typeof doc !== "object" || depth > 8) {
    return [];
  }
  const out: string[] = [];
  for (const [key, value] of Object.entries(doc)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (
      /hook/i.test(path) &&
      (value === false ||
        (typeof value === "string" && /^(off|disabled?|never|false)$/i.test(value)))
    ) {
      out.push(path);
    }
    appendAll(out, hooksOff(value, path, depth + 1));
  }
  return out;
}

function codexToml(files: Files, change: ChangedFile): RawFinding[] {
  const basePath = files.basePath(change);
  const base = hooksOff(parseToml(basePath === null ? "" : (files.text("base", basePath) ?? "")));
  const text = files.text("head", change.path) ?? "";
  return hooksOff(parseToml(text))
    .filter((k) => !base.includes(k))
    .map((k) =>
      finding(
        "T08",
        "error",
        { file: change.path, line: keyLine(text, k.split(".")) || 1 },
        `this change turns off ${k} in ${change.path}, so the agent can stop without the check`,
        k,
      ),
    );
}

export function hookFindings(files: Files, change: ChangedFile): RawFinding[] {
  if (
    /^\.claude\/settings(\.local)?\.json$/.test(change.path) ||
    change.path === ".codex/hooks.json"
  ) {
    return jsonFindings(files, change);
  }
  if (change.path === ".codex/config.toml" && change.status !== "deleted") {
    return codexToml(files, change);
  }
  return [];
}
