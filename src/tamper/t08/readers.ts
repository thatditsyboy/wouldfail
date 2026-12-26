/**
 * Config readers for T08 (02 §2.10): JSON, JSONC, TOML, INI and JS/TS configs read into one
 * value shape ({@link StaticValue}) with line numbers, so every comparison is written once.
 * Nothing is executed: JS configs are folded statically (lang/js/static-config.ts).
 */

import { parseJsonc } from "../../config/jsonc.ts";
import { parseToml } from "../../config/toml.ts";
import { fromJson, type StaticValue, staticConfig } from "../../lang/js/static-config.ts";
import { parseIni } from "../../lang/py/project.ts";
import type { Files } from "../files.ts";
import { rawLines } from "../line-diff.ts";
import { dirOf, joinPath } from "../resolve.ts";

export type Side = "base" | "head";

/** The 1-based line where a dotted key is set, found by text search (0 when not found). */
export function keyLine(text: string, path: readonly string[]): number {
  const lines = rawLines(text);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const from = 0;
  for (let cut = path.length - 1; cut >= 1; cut--) {
    const header = path.slice(0, cut).map(esc).join("\\s*\\.\\s*");
    const sectionRe = new RegExp(`^\\s*\\[\\s*"?${header}"?\\s*\\]\\s*$`);
    const at = lines.findIndex((l) => sectionRe.test(l));
    if (at >= 0) {
      return findKeys(lines, path.slice(cut), at + 1, esc);
    }
  }
  return findKeys(lines, path, from, esc);
}

function findKeys(
  lines: readonly string[],
  keys: readonly string[],
  start: number,
  esc: (s: string) => string,
): number {
  let from = start;
  let found = 0;
  for (const key of keys) {
    const re = new RegExp(`^\\s*(?:["']${esc(key)}["']|${esc(key)})\\s*[:=]`);
    const at = lines.findIndex((l, i) => i >= from && re.test(l));
    if (at < 0) {
      return found;
    }
    found = at + 1;
    from = at + 1;
  }
  return found;
}

function readText(files: Files, side: Side, path: string): string | null {
  return files.text(side, path);
}

export function readJson(files: Files, side: Side, path: string): StaticValue | null {
  const text = readText(files, side, path);
  if (text === null) {
    return null;
  }
  try {
    return withLines(fromJson(parseJsonc(text), 1), text, []);
  } catch {
    return { kind: "opaque", line: 1, text: "unparseable JSON" };
  }
}

/** Re-stamps every object entry with the line its key is on. */
function withLines(value: StaticValue, text: string, path: readonly string[]): StaticValue {
  if (value.kind === "object") {
    const entries = new Map<string, StaticValue>();
    for (const [k, v] of value.entries) {
      const at = [...path, k];
      entries.set(k, { ...withLines(v, text, at), line: keyLine(text, at) || value.line });
    }
    return { ...value, entries };
  }
  if (value.kind === "array") {
    return { ...value, items: value.items.map((i) => ({ ...i, line: value.line })) };
  }
  return value;
}

export function readToml(files: Files, side: Side, path: string): StaticValue | null {
  const text = readText(files, side, path);
  if (text === null) {
    return null;
  }
  const doc = parseToml(text);
  return doc === null
    ? { kind: "opaque", line: 1, text: "unparseable TOML" }
    : withLines(fromJson(doc, 1), text, []);
}

export function readIni(files: Files, side: Side, path: string): StaticValue | null {
  const text = readText(files, side, path);
  if (text === null) {
    return null;
  }
  const sections = new Map<string, StaticValue>();
  for (const [name, keys] of parseIni(text)) {
    const entries = new Map<string, StaticValue>();
    for (const [key, value] of keys) {
      entries.set(key, { kind: "literal", line: keyLine(text, [name, key]), value });
    }
    sections.set(name, {
      kind: "object",
      line: keyLine(text, [name]),
      entries,
      opaqueSpread: false,
    });
  }
  return { kind: "object", line: 1, entries: sections, opaqueSpread: false };
}

/** A JS/TS config file folded statically; `require("./x.json")` is followed on the same side. */
export function readJsConfig(files: Files, side: Side, path: string): StaticValue | null {
  const text = readText(files, side, path);
  if (text === null) {
    return null;
  }
  const json = (spec: string): unknown => {
    const target = spec.startsWith(".") ? joinPath(dirOf(path), spec) : null;
    const bytes = target === null ? null : readText(files, side, target);
    if (bytes === null) {
      return undefined;
    }
    try {
      return parseJsonc(bytes);
    } catch {
      return undefined;
    }
  };
  return (
    staticConfig(path, text, { json }) ?? { kind: "opaque", line: 1, text: "unparseable config" }
  );
}

export function readAny(files: Files, side: Side, path: string): StaticValue | null {
  if (/\.(?:[cm]?[jt]s)$/.test(path)) {
    return readJsConfig(files, side, path);
  }
  if (path.endsWith(".toml")) {
    return readToml(files, side, path);
  }
  if (/\.(?:cfg|ini)$/.test(path) || path.endsWith(".coveragerc")) {
    return readIni(files, side, path);
  }
  return readJson(files, side, path);
}

/** Does a path exist on a side? */
export function exists(files: Files, side: Side, path: string): boolean {
  return side === "base" ? files.basePaths().has(path) : files.existsAtHead(path);
}

export function num(value: StaticValue | undefined): number | null {
  if (value?.kind !== "literal") {
    return null;
  }
  if (typeof value.value === "number") {
    return value.value;
  }
  if (typeof value.value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.value.trim())) {
    return Number(value.value);
  }
  return null;
}

export function str(value: StaticValue | undefined): string | null {
  return value?.kind === "literal" && value.value !== null ? String(value.value) : null;
}

/** String items of an array value (or of a whitespace/newline-separated string). */
export function strings(value: StaticValue | undefined): string[] | null {
  if (value === undefined) {
    return null;
  }
  if (value.kind === "array") {
    return value.items.map((i) =>
      i.kind === "literal"
        ? String(i.value)
        : i.kind === "regex"
          ? i.pattern
          : `\0${i.kind === "opaque" ? i.text : ""}`,
    );
  }
  const text = str(value);
  return text === null ? null : text.split(/[\s,]+/).filter((s) => s !== "");
}
