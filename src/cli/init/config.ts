/**
 * `init --config` (FR-91, FR-106, TC-INI-021): a commented `wouldfail.config.json` (JSON with
 * comments) whose `$schema` names the schema of the running version. Values and comments come
 * from config/schema.ts, so the file always validates and shows the current defaults. `mode` is
 * left commented out: unset, the CLI gates and the Action observes (R23).
 */
import { CONFIG_SCHEMA_ID, KEY_BY_PATH, type KeyDef } from "../../config/schema.ts";

export const CONFIG_PATH = "wouldfail.config.json";

/** `https://unpkg.com/wouldfail@<version>/schema/config.v1.json`. */
export function versionedSchemaUrl(version: string): string {
  return CONFIG_SCHEMA_ID.replace("/wouldfail/", `/wouldfail@${version}/`);
}

const TOP_KEYS = ["failOn", "runner", "include", "exclude", "maxMutants", "budget"] as const;
const THRESHOLD_KEYS = ["warnBelow", "failBelow", "minMutants"] as const;

function def(path: string): KeyDef {
  const key = KEY_BY_PATH.get(path);
  if (key === undefined) {
    throw new Error(`config key ${path} is not in the schema`);
  }
  return key;
}

function shownDefault(key: KeyDef): string {
  // Percent keys are stored as fractions; the file shows the percent form users type.
  const value =
    key.type.kind === "percent" && typeof key.default === "number"
      ? Math.round(key.default * 100)
      : key.default;
  return JSON.stringify(value);
}

function entry(key: KeyDef, name: string, indent: string, last: boolean): string[] {
  return [
    `${indent}// ${key.description}`,
    `${indent}"${name}": ${shownDefault(key)}${last ? "" : ","}`,
  ];
}

export function configText(version: string): string {
  const mode = def("mode");
  const top = TOP_KEYS.flatMap((name, i) => [
    "",
    ...entry(def(name), name, "  ", i === TOP_KEYS.length - 1),
  ]);
  const thresholds = THRESHOLD_KEYS.flatMap((name, i) =>
    entry(def(`thresholds.${name}`), name, "    ", i === THRESHOLD_KEYS.length - 1),
  );
  return [
    "// wouldfail config (JSON with comments). Every key is optional; the values below are the",
    "// defaults. Reference: https://github.com/thatditsyboy/wouldfail/blob/main/docs/config.md",
    "{",
    `  "$schema": ${JSON.stringify(versionedSchemaUrl(version))},`,
    "",
    `  // ${mode.description}`,
    "  // Unset: the CLI gates and the GitHub Action observes. Set it here, on the default branch,",
    "  // to make the pull-request check blocking.",
    '  // "mode": "gate",',
    "",
    "  // Scores are percentages of the scored mutants that a test caught.",
    '  "thresholds": {',
    ...thresholds,
    "  },",
    ...top,
    "}",
    "",
  ].join("\n");
}
