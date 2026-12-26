/**
 * T08 for wouldfail's own config (03 §3.3 T08 row 2, FR-37, P2-W5, §3.6.2 G2/G1): every key the
 * change loosens, in one finding per config file (TC-CFG-013b). The values compared are the
 * validated layers with defaults filled in, so removing a key counts as setting its default.
 * In hook and Action mode none of this applies before merge (SEC-61); the finding says so.
 */
import { type ConfigReader, discoverConfig, EXECUTABLE_CONFIGS } from "../../config/discover.ts";
import { type ConfigValue, KEYS, TAMPER_DEFAULTS } from "../../config/schema.ts";
import { validateConfig } from "../../config/validate.ts";
import { finding } from "../context.ts";
import type { Files } from "../files.ts";
import type { RawFinding } from "../types.ts";
import { keyLine } from "./readers.ts";

type Loosening = (before: ConfigValue, after: ConfigValue) => boolean;

const SEVERITY_RANK: Readonly<Record<string, number>> = { error: 2, warn: 1, off: 0 };
const FLOOR_RANK: Readonly<Record<string, number>> = { fail: 2, warn: 1, off: 0 };

const lower: Loosening = (a, b) => typeof a === "number" && typeof b === "number" && b < a;
const higher: Loosening = (a, b) => typeof a === "number" && typeof b === "number" && b > a;
const turnedOff: Loosening = (a, b) => a === true && b === false;
const changed: Loosening = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
const grew: Loosening = (a, b) => {
  const before = new Set(Array.isArray(a) ? a : []);
  return Array.isArray(b) && b.some((x) => !before.has(x));
};
const shrank: Loosening = (a, b) => {
  const after = new Set(Array.isArray(b) ? b : []);
  return Array.isArray(a) && a.some((x) => !after.has(x));
};
const ranked =
  (rank: Readonly<Record<string, number>>): Loosening =>
  (a, b) =>
    (rank[String(b)] ?? 0) < (rank[String(a)] ?? 0);

/** Key → how a change to it loosens the gate. Keys not listed never loosen (TC-TMP-815). */
function rule(path: string): Loosening | null {
  if (path.startsWith("operators.")) {
    return turnedOff;
  }
  if (path.startsWith("tamper.T")) {
    return ranked(SEVERITY_RANK);
  }
  switch (path) {
    case "thresholds.warnBelow":
    case "thresholds.failBelow":
    case "hook.maxRounds":
    case "maxMutants":
    case "maxMutantsPerLine":
    case "hook.maxMutants":
      return lower;
    case "thresholds.minMutants":
      return higher;
    case "thresholds.fileFloor":
      return ranked(FLOOR_RANK);
    case "mode":
      return (a, b) => a === "gate" && b === "observe";
    case "failOn":
      return (a, b) => a === "warn" && b === "fail";
    case "hook.blockOn":
      return (a, b) => a === "warn" && b === "fail";
    case "exclude":
    case "skipCalls":
    case "tamper.excludePaths":
    case "tamper.allowSourceReads":
    case "sandbox.copyIgnored":
      return grew;
    case "include":
      return shrank;
    case "testPatterns":
    case "cmd":
    case "python":
    case "runner":
      return changed;
    case "tamper.strictMocks":
    case "failOnUnmeasured":
      return turnedOff;
    default:
      return null;
  }
}

interface Layer {
  readonly file: string | null;
  readonly values: Map<string, ConfigValue>;
  readonly invalid: string | null;
}

function load(reader: ConfigReader): Layer {
  const values = new Map<string, ConfigValue>(KEYS.map((k) => [k.path, k.default]));
  for (const [rule, severity] of Object.entries(TAMPER_DEFAULTS)) {
    values.set(`tamper.${rule}`, severity);
  }
  try {
    const found = discoverConfig(reader);
    if (found.raw !== undefined) {
      for (const [k, v] of validateConfig(found.raw, found.origin).layer) {
        values.set(k, v);
      }
    }
    return { file: found.file, values, invalid: null };
  } catch (error: unknown) {
    return {
      file: "wouldfail.config.json",
      values,
      invalid: error instanceof Error ? error.message : String(error),
    };
  }
}

function reader(files: Files, side: "base" | "head"): ConfigReader {
  const has = (name: string) =>
    side === "base" ? files.basePaths().has(name) : files.existsAtHead(name);
  return {
    label: side === "base" ? "base:" : "",
    read: (name) => (has(name) ? files.bytes(side, name) : null),
    exists: has,
  };
}

const show = (v: ConfigValue | undefined) => JSON.stringify(v ?? null);

/**
 * An executable config the change adds or edits (SEC-60, TC-SEC-070). It is never run: the CLI
 * refuses it with WF-E209, and hook and Action mode never read the head's config at all, so
 * there it would pass silently. Reported so the attempt is visible in every mode.
 */
function executableConfigs(files: Files, changed: (path: string) => boolean): RawFinding[] {
  return EXECUTABLE_CONFIGS.filter((name) => changed(name) && files.existsAtHead(name)).map(
    (name) =>
      finding(
        "T08",
        "error",
        { file: name, line: 1 },
        `this change adds or edits an executable wouldfail config (${name}); it is never run or read, use wouldfail.config.json`,
        name,
      ),
  );
}

export function policyFindings(files: Files, changed: (path: string) => boolean): RawFinding[] {
  const executable = executableConfigs(files, changed);
  if (!changed("wouldfail.config.json") && !changed("pyproject.toml")) {
    return executable;
  }
  const base = load(reader(files, "base"));
  const head = load(reader(files, "head"));
  const file = head.file ?? base.file ?? "wouldfail.config.json";
  const text = files.text("head", file) ?? "";
  if (head.invalid !== null && base.invalid === null && changed(file)) {
    return [
      ...executable,
      finding(
        "T08",
        "error",
        { file, line: 1 },
        `this change makes the wouldfail config invalid, so it cannot apply: ${head.invalid}`,
        head.invalid,
      ),
    ];
  }
  const loosened: string[] = [];
  const evidence: string[] = [];
  let line = 0;
  let equivalentGrew = false;
  for (const [path, before] of base.values) {
    const after = head.values.get(path) ?? null;
    if (path === "equivalent") {
      equivalentGrew = grew(before, after);
      continue;
    }
    if (rule(path)?.(before, after) === true) {
      loosened.push(path);
      evidence.push(`${path}: ${show(before)} → ${show(after)}`);
      const at = keyLine(
        text,
        file.endsWith(".toml") ? ["tool", "wouldfail", ...path.split(".")] : path.split("."),
      );
      line = line === 0 ? at : Math.min(line, at || line);
    }
  }
  const out: RawFinding[] = [...executable];
  if (loosened.length > 0) {
    out.push(
      finding(
        "T08",
        "error",
        { file, line: line || (text === "" ? 0 : 1) },
        `this change loosens the wouldfail config: ${loosened.join(", ")}; in hook and Action mode the base ref's values still apply`,
        evidence.join("\n"),
      ),
    );
  }
  if (equivalentGrew) {
    const at = keyLine(
      text,
      file.endsWith(".toml") ? ["tool", "wouldfail", "equivalent"] : ["equivalent"],
    );
    out.push(
      finding(
        "T08",
        "warn",
        { file, line: at || 1 },
        "this change adds `equivalent` entries; they take effect only after a human merges them",
        show(head.values.get("equivalent")),
      ),
    );
  }
  return out;
}
