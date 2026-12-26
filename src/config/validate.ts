/**
 * Config validation (02 §3.2, FR-81, SEC-70). Driven entirely by KEYS in schema.ts.
 *
 * - unknown key → WF-E203 with the closest dotted path (Damerau-Levenshtein ≤ 3)
 * - wrong type or range → WF-E204 naming the dotted path and the expected type
 * - `__proto__`, `constructor`, `prototype` at any depth → WF-E203
 * - `hook.maxRounds` > 3 is clamped to 3 with WF-W101 (R5); < 1 → WF-E204
 * The first problem in file order is reported, so every failure prints one what and one fix line.
 */

import { patternAdmitsHardDenied } from "../core/env-names.ts";
import { type Advisory, advisoryOf, type ErrorCode, WouldfailError } from "../core/errors.ts";
import {
  CALLEE_PATTERN,
  type ConfigValue,
  ENV_NAME_PATTERN,
  FINGERPRINT_PATTERN,
  GROUPS,
  KEY_BY_PATH,
  KEYS,
  type KeyDef,
  type KeyType,
} from "./schema.ts";

/** Keys set explicitly by one source, dotted path → normalised value. */
export type ConfigLayer = ReadonlyMap<string, ConfigValue>;

export interface ValidatedLayer {
  readonly layer: ConfigLayer;
  readonly advisories: readonly Advisory[];
}

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FINGERPRINT_RE = new RegExp(FINGERPRINT_PATTERN);
const ENV_NAME_RE = new RegExp(ENV_NAME_PATTERN);
const CALLEE_RE = new RegExp(CALLEE_PATTERN);
const MAX_ROUNDS = 3;

/** Human description of what a key accepts, used in WF-E204 messages and docs. */
export function describeType(type: KeyType): string {
  switch (type.kind) {
    case "enum":
      return `one of ${type.values.map((v) => JSON.stringify(v)).join(", ")}`;
    case "boolean":
      return "true or false";
    case "int":
      return `an integer from ${type.min} to ${type.max}`;
    case "number":
      return `a number from ${type.min} to ${type.max}`;
    case "percent":
      return "a percentage from 0 to 100, or a fraction from 0 to 1";
    case "intOrAuto":
      return `"auto" or an integer from ${type.min} to ${type.max}`;
    case "uint32OrNull":
      return "an integer from 0 to 4294967295, or null";
    case "string":
      return `a string of at most ${type.maxLength} characters${type.nullable ? ", or null" : ""}`;
    case "stringArray":
      return `an array of at most ${type.maxItems} ${ITEM_NAMES[type.item]}${type.nullable ? ", or null" : ""}`;
  }
}

const ITEM_NAMES = {
  glob: "glob strings",
  envName: "env var names (letters, digits, _ and * wildcards)",
  fingerprint: "mutant fingerprints (`<file>#<operator>#<8 hex>`)",
  callee: "callee patterns such as `metrics.*` (the first segment may not be a wildcard)",
} as const;

export function shown(value: unknown): string {
  // JSON.stringify prints a non-finite number (1e400 parses to Infinity) as `null` (review m4).
  const text =
    typeof value === "number" && !Number.isFinite(value)
      ? String(value)
      : (JSON.stringify(value) ?? String(value));
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function validItem(item: KeyType & { kind: "stringArray" }, value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0")) {
    return false;
  }
  switch (item.item) {
    case "glob":
      return value.length > 0 && value.length <= 512;
    case "envName":
      return ENV_NAME_RE.test(value);
    case "fingerprint":
      return value.length <= 1024 && FINGERPRINT_RE.test(value);
    case "callee":
      return CALLEE_RE.test(value);
  }
}

/** Returns the normalised value, or `undefined` when `value` does not fit `type`. */
export function coerceValue(type: KeyType, value: unknown): ConfigValue | undefined {
  switch (type.kind) {
    case "enum":
      return typeof value === "string" && type.values.includes(value) ? value : undefined;
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "int":
      return isInt(value, type.min, type.max) ? value : undefined;
    case "number":
      return isNumber(value, type.min, type.max) ? value : undefined;
    case "percent":
      return isNumber(value, 0, 100) ? (value > 1 ? value / 100 : value) : undefined;
    case "intOrAuto":
      return value === "auto" || isInt(value, type.min, type.max) ? value : undefined;
    case "uint32OrNull":
      return value === null || isInt(value, 0, 0xffff_ffff) ? value : undefined;
    case "string":
      if (value === null) {
        return type.nullable ? null : undefined;
      }
      return typeof value === "string" && value.length <= type.maxLength && !value.includes("\0")
        ? value
        : undefined;
    case "stringArray":
      if (value === null) {
        return type.nullable ? null : undefined;
      }
      return Array.isArray(value) &&
        value.length <= type.maxItems &&
        value.every((v) => validItem(type, v))
        ? [...(value as string[])]
        : undefined;
  }
}

/** Damerau-Levenshtein distance (optimal string alignment). */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[] = new Array<number>(rows * cols).fill(0);
  const at = (i: number, j: number): number => d[i * cols + j] ?? 0;
  for (let i = 0; i < rows; i++) {
    d[i * cols] = i;
  }
  for (let j = 0; j < cols; j++) {
    d[j] = j;
  }
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, at(i - 2, j - 2) + 1);
      }
      d[i * cols + j] = best;
    }
  }
  return at(rows - 1, cols - 1);
}

/** Closest known dotted path within distance 3, if any. */
export function suggestKey(path: string): string | undefined {
  let best: { path: string; distance: number } | undefined;
  for (const candidate of [...KEYS.map((k) => k.path), ...GROUPS].sort()) {
    const distance = editDistance(path, candidate);
    if (distance <= 3 && (best === undefined || distance < best.distance)) {
      best = { path: candidate, distance };
    }
  }
  return best?.path;
}

/** The fix line names the file the bad value came from (review m3). */
function fail(code: ErrorCode, message: string, origin: string): never {
  const file = origin.length > 0 ? origin : "the config file";
  const hint =
    code === "WF-E203"
      ? `remove the key or fix its spelling in ${file}; \`wouldfail schema config\` lists every key`
      : `fix the value in ${file}; \`wouldfail schema config\` lists the allowed values`;
  throw new WouldfailError(code, `${origin}: ${message}`, hint);
}

interface WalkState {
  readonly origin: string;
  readonly layer: Map<string, ConfigValue>;
  readonly advisories: Advisory[];
}

/** Names the offending entry, `skipCalls[<i>]`, so a wildcard pattern is easy to find (TC-CFG-026). */
function badCallee(def: KeyDef, value: unknown, state: WalkState): void {
  if (!Array.isArray(value) || def.type.kind !== "stringArray") {
    return;
  }
  const type = def.type;
  const index = value.findIndex((item) => !validItem(type, item));
  if (index >= 0 && typeof value[index] === "string") {
    fail(
      "WF-E204",
      `${def.path}[${index}] must be a callee pattern whose first segment is a name, such as \`metrics.*\`; a leading wildcard would skip calls nobody named (got ${shown(value[index])})`,
      state.origin,
    );
  }
}

function checkLeaf(def: KeyDef, value: unknown, state: WalkState): void {
  if (def.path === "hook.maxRounds" && isInt(value, MAX_ROUNDS + 1, Number.MAX_SAFE_INTEGER)) {
    state.advisories.push(
      advisoryOf("WF-W101", `hook.maxRounds clamped to ${MAX_ROUNDS} (was ${value})`),
    );
    state.layer.set(def.path, MAX_ROUNDS);
    return;
  }
  const coerced = coerceValue(def.type, value);
  if (coerced === undefined && def.type.kind === "stringArray" && def.type.item === "callee") {
    badCallee(def, value, state);
  }
  if (coerced === undefined) {
    fail(
      "WF-E204",
      `${def.path} must be ${describeType(def.type)} (got ${shown(value)})`,
      state.origin,
    );
  }
  if (def.path === "env.pass") {
    const denied = (coerced as readonly string[]).find((name) => patternAdmitsHardDenied(name));
    if (denied !== undefined) {
      throw new WouldfailError(
        "WF-E204",
        `${state.origin}: env.pass: ${JSON.stringify(denied)} admits a hard-denied env name (SEC-40)`,
        `remove ${JSON.stringify(denied)} from \`env.pass\` or narrow it; names such as GITHUB_TOKEN, ACTIONS_* and DYLD_* can never be passed`,
      );
    }
  }
  state.layer.set(def.path, coerced);
}

function walk(value: unknown, prefix: string, state: WalkState): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(
      "WF-E204",
      `${prefix === "" ? "the config" : prefix} must be an object (got ${shown(value)})`,
      state.origin,
    );
  }
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (PROTO_KEYS.has(key)) {
      fail("WF-E203", `key ${JSON.stringify(path)} is not allowed`, state.origin);
    }
    const def = KEY_BY_PATH.get(path);
    if (def !== undefined) {
      checkLeaf(def, child, state);
    } else if (GROUPS.includes(path)) {
      walk(child, path, state);
    } else {
      const suggestion = suggestKey(path);
      const hint = suggestion === undefined ? "" : ` (did you mean ${JSON.stringify(suggestion)}?)`;
      fail("WF-E203", `unknown key ${JSON.stringify(path)}${hint}`, state.origin);
    }
  }
}

/**
 * Validates one parsed config document. `origin` names the source in messages
 * (`wouldfail.config.json`, `pyproject.toml [tool.wouldfail]`, `main:wouldfail.config.json`).
 */
export function validateConfig(raw: unknown, origin: string): ValidatedLayer {
  const state: WalkState = { origin, layer: new Map(), advisories: [] };
  walk(raw, "", state);
  state.layer.delete("$schema");
  return { layer: state.layer, advisories: state.advisories };
}
