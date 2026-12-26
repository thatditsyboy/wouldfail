/**
 * Merges, never overwrites (03 §1.7, FR-91 AC, TC-INI-007, TC-INI-012). A hooks file gains one
 * Stop group holding our handler unless a wouldfail handler is already there; everything else in
 * the file is kept. AGENTS.md gets the block between `<!-- wouldfail:start -->` and
 * `<!-- wouldfail:end -->` exactly once. A file that cannot be merged safely (JSON with comments,
 * a non-object, duplicate markers) is refused with a reason, never rewritten.
 */

export type MergeResult =
  | { readonly kind: "unchanged" }
  | { readonly kind: "write"; readonly text: string; readonly added: string | null }
  | { readonly kind: "refuse"; readonly reason: string };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isScalar = (value: Json): boolean => typeof value !== "object" || value === null;

/**
 * JSON with 2-space indent, arrays of scalars on one line (`["hook", "claude"]`), the style of
 * the files in integrations/ and of most hand-written settings files.
 */
export function formatJson(value: Json, indent = ""): string {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "[]";
    }
    if (value.every(isScalar)) {
      return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
    }
    return `[\n${value.map((v) => `${inner}${formatJson(v, inner)}`).join(",\n")}\n${indent}]`;
  }
  if (isObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return "{}";
    }
    const body = entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatJson(v, inner)}`);
    return `{\n${body.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/** A handler that runs `wouldfail hook <harness>` in exec or shell form. */
export function isWouldfailHandler(handler: Json): boolean {
  if (!isObject(handler)) {
    return false;
  }
  const command = handler["command"];
  const args = handler["args"];
  if (typeof command !== "string") {
    return false;
  }
  if (/\bwouldfail\s+hook\b/.test(command)) {
    return true;
  }
  const binary = command === "wouldfail" || command.endsWith("/wouldfail");
  return binary && Array.isArray(args) && args[0] === "hook";
}

function hasWouldfailHook(groups: Json[]): boolean {
  return groups.some(
    (group) =>
      isObject(group) && Array.isArray(group["hooks"]) && group["hooks"].some(isWouldfailHandler),
  );
}

function parseObject(text: string): JsonObject | string {
  let parsed: Json;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    return "it is not plain JSON (comments or a syntax error), so it cannot be merged without losing content";
  }
  return isObject(parsed) ? parsed : "its top level is not a JSON object";
}

/** The Stop group from one of our hook templates. */
export function stopGroup(template: string): JsonObject {
  const parsed = JSON.parse(template) as JsonObject;
  const hooks = parsed["hooks"] as JsonObject;
  const group = (hooks["Stop"] as Json[])[0];
  if (!isObject(group)) {
    throw new Error("hook template has no Stop group");
  }
  return group;
}

/**
 * Adds the template's Stop group to `existing`. A missing file gets the template bytes unchanged
 * (byte for byte, R-AG5); a file that already runs wouldfail is left alone (idempotent).
 */
export function mergeHookFile(existing: string | null, template: string): MergeResult {
  if (existing === null) {
    return { kind: "write", text: template, added: null };
  }
  const root = parseObject(existing);
  if (typeof root === "string") {
    return { kind: "refuse", reason: root };
  }
  const hooks = root["hooks"] ?? {};
  if (!isObject(hooks)) {
    return { kind: "refuse", reason: '"hooks" is not an object' };
  }
  const stop = hooks["Stop"] ?? [];
  if (!Array.isArray(stop)) {
    return { kind: "refuse", reason: '"hooks.Stop" is not an array' };
  }
  if (hasWouldfailHook(stop)) {
    return { kind: "unchanged" };
  }
  const group = stopGroup(template);
  const merged: JsonObject = { ...root, hooks: { ...hooks, Stop: [...stop, group] } };
  return { kind: "write", text: `${formatJson(merged)}\n`, added: formatJson(group) };
}

export const AGENTS_START = "<!-- wouldfail:start -->";
export const AGENTS_END = "<!-- wouldfail:end -->";

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Inserts or replaces the marked block in AGENTS.md; other content is kept as it is. */
export function mergeAgentsMd(existing: string | null, blockFile: string): MergeResult {
  if (existing === null) {
    return { kind: "write", text: blockFile, added: null };
  }
  const block = blockFile.replace(/\n$/, "");
  const starts = count(existing, AGENTS_START);
  const ends = count(existing, AGENTS_END);
  if (starts === 0 && ends === 0) {
    const separator = existing.length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    return { kind: "write", text: `${existing}${separator}${blockFile}`, added: null };
  }
  const start = existing.indexOf(AGENTS_START);
  const end = existing.indexOf(AGENTS_END);
  if (starts !== 1 || ends !== 1 || end < start) {
    return {
      kind: "refuse",
      reason: `it has ${starts} start and ${ends} end wouldfail markers; expected one pair in order`,
    };
  }
  const text = `${existing.slice(0, start)}${block}${existing.slice(end + AGENTS_END.length)}`;
  return text === existing ? { kind: "unchanged" } : { kind: "write", text, added: null };
}
