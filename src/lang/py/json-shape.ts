/**
 * Field-by-field checks for JSON the Python helper returns (its answers are input like any
 * other, P4-W3): every mismatch is WF-E401, never a guess.
 */
import { WouldfailError } from "../../core/errors.ts";

export type Json = Record<string, unknown>;

export function bad(what: string): never {
  throw new WouldfailError("WF-E401", `the Python helper returned an invalid response: ${what}`);
}

export function obj(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    bad(`${what} is not an object`);
  }
  return value as Json;
}

export function int(o: Json, key: string, min = 0): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) {
    bad(`${key} is not an integer >= ${min}`);
  }
  return v;
}

export function str(o: Json, key: string): string {
  const v = o[key];
  if (typeof v !== "string") {
    bad(`${key} is not a string`);
  }
  return v;
}

export function bool(o: Json, key: string): boolean {
  const v = o[key];
  if (typeof v !== "boolean") {
    bad(`${key} is not a boolean`);
  }
  return v;
}

export function arr(o: Json, key: string): unknown[] {
  const v = o[key];
  if (!Array.isArray(v)) {
    bad(`${key} is not an array`);
  }
  return v;
}

export function strs(o: Json, key: string): string[] {
  return arr(o, key).map((v) => (typeof v === "string" ? v : bad(`${key} holds a non-string`)));
}

export function oneOf<T extends string>(o: Json, key: string, allowed: readonly T[]): T {
  const v = str(o, key);
  return (allowed as readonly string[]).includes(v) ? (v as T) : bad(`${key} is ${v}`);
}

/** The envelope every command shares: `{ok: true, ...}` or a typed helper error. */
export function parseEnvelope(stdout: Buffer, command: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(stdout.toString("utf8"));
  } catch {
    bad(`${command}: output is not JSON`);
  }
  const o = obj(value, command);
  if (o["ok"] === true) {
    return o;
  }
  const error = obj(o["error"], `${command} error`);
  throw new WouldfailError(
    "WF-E401",
    `the Python helper refused \`${command}\`: ${str(error, "code")}: ${str(error, "message")}`,
  );
}
