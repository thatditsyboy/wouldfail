/**
 * `[tool.wouldfail]` from pyproject.toml (02 §3.2), read with the bundled smol-toml. Nothing is
 * evaluated. smol-toml builds null-prototype tables, so a `__proto__` key stays an ordinary key
 * for the validator to reject.
 */
import { parse, TomlError } from "smol-toml";
import { JsoncError } from "./jsonc.ts";

export interface PyprojectConfig {
  /** True when the file has a `[tool.wouldfail]` table. */
  readonly present: boolean;
  readonly value: unknown;
}

/** Parses pyproject.toml text. Syntax errors become JsoncError so callers report file:line:col. */
export function readPyprojectConfig(text: string): PyprojectConfig {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error: unknown) {
    if (error instanceof TomlError) {
      const first = error.message.split("\n")[0] ?? "invalid TOML";
      throw new JsoncError(first.replace(/^Invalid TOML document: /, ""), error.line, error.column);
    }
    throw error;
  }
  const tool = (doc as Record<string, unknown>)["tool"];
  if (typeof tool !== "object" || tool === null || !Object.hasOwn(tool, "wouldfail")) {
    return { present: false, value: undefined };
  }
  return { present: true, value: (tool as Record<string, unknown>)["wouldfail"] };
}

/**
 * Parses TOML text for read-only inspection (pytest settings, dependency lists in lang/py).
 * Returns null on a syntax error: callers treat an unreadable file as absent, never as config.
 */
export function parseToml(text: string): unknown {
  try {
    return parse(text);
  } catch (error: unknown) {
    if (error instanceof TomlError) {
      return null;
    }
    throw error;
  }
}
