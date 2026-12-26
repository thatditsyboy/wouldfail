/**
 * CLI flag values → a config layer (02 §3.2 precedence: flags > file > context defaults >
 * built-in). Flags reuse the schema types, so `--warn-below 90` and `"warnBelow": 90` validate
 * and normalise identically. A bad flag value is WF-E201 (usage), naming the flag.
 */
import { patternAdmitsHardDenied } from "../core/env-names.ts";
import { WouldfailError } from "../core/errors.ts";
import { type ConfigValue, FLAG_KEYS, type KeyDef } from "./schema.ts";
import { type ConfigLayer, coerceValue, describeType, shown } from "./validate.ts";

export type FlagInput = string | boolean | readonly string[];

const NUMERIC = /^-?\d+(?:\.\d+)?$/;

function fromText(def: KeyDef, raw: string): unknown {
  switch (def.type.kind) {
    case "int":
    case "number":
    case "percent":
    case "uint32OrNull":
      return NUMERIC.test(raw) ? Number(raw) : raw;
    case "intOrAuto":
      return raw === "auto" ? raw : NUMERIC.test(raw) ? Number(raw) : raw;
    default:
      return raw;
  }
}

function coerceFlag(def: KeyDef, input: FlagInput): ConfigValue {
  const flag = `--${def.flag?.name ?? def.path}`;
  const raw =
    def.type.kind === "stringArray"
      ? typeof input === "string"
        ? [input]
        : input
      : typeof input === "string"
        ? fromText(def, input)
        : input;
  const value = coerceValue(def.type, raw);
  if (value === undefined) {
    throw new WouldfailError(
      "WF-E201",
      `${flag} must be ${describeType(def.type)} (got ${shown(input)})`,
    );
  }
  if (def.path === "env.pass") {
    const denied = (value as readonly string[]).find((name) => patternAdmitsHardDenied(name));
    if (denied !== undefined) {
      // OQ-21: the name is the problem, not the syntax, so the flag form is WF-E204 like config.
      throw new WouldfailError(
        "WF-E204",
        `${flag} ${denied}: this pattern admits a hard-denied env name (SEC-40), which can never be passed`,
        `drop \`${flag} ${denied}\` or narrow it; names such as GITHUB_TOKEN, ACTIONS_* and DYLD_* can never be passed`,
      );
    }
  }
  return value;
}

/** Builds the flag layer from parsed flag values keyed by flag name (`warn-below`). */
export function flagLayer(values: Readonly<Record<string, FlagInput | undefined>>): ConfigLayer {
  const layer = new Map<string, ConfigValue>();
  for (const def of FLAG_KEYS) {
    const input = values[def.flag?.name ?? ""];
    if (input !== undefined) {
      layer.set(def.path, coerceFlag(def, input));
    }
  }
  return layer;
}
