/**
 * Config schema v1: the single source of truth (02 §3.2, TC-CFG-017).
 *
 * Every key is declared once here with its type, default, range, CLI flag, description and
 * `since`. The validator (validate.ts), schema/config.v1.json (scripts/gen-schema.mjs), the CLI
 * help (cli/help.ts) and docs/config.md (scripts/gen-docs.mjs) are all generated from KEYS.
 *
 * This file imports nothing outside core, so scripts can load it with Node type stripping.
 */

export const OPERATOR_CLASSES = [
  "boundary",
  "equality",
  "logical",
  "boolean",
  "arithmetic",
  "return",
  "negate",
  "delete",
  "constant",
] as const;

/** Default severity per tamper rule (01 §5.1 D table; T11/T12 from 03 §4). */
export const TAMPER_DEFAULTS = {
  T01: "error",
  T02: "error",
  T03: "warn",
  T04: "warn",
  T05: "error",
  T06: "warn",
  T07: "warn",
  T08: "error",
  T09: "error",
  T10: "warn",
  T11: "error",
  T12: "error",
} as const satisfies Record<string, "error" | "warn">;

export const TAMPER_RULES = Object.keys(TAMPER_DEFAULTS) as Array<keyof typeof TAMPER_DEFAULTS>;

export type KeyType =
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "boolean" }
  | { readonly kind: "int"; readonly min: number; readonly max: number }
  | { readonly kind: "number"; readonly min: number; readonly max: number }
  /** `(1, 100]` is a percent, `[0, 1]` a fraction; normalised to a fraction. */
  | { readonly kind: "percent" }
  | { readonly kind: "intOrAuto"; readonly min: number; readonly max: number }
  | { readonly kind: "uint32OrNull" }
  | {
      readonly kind: "string";
      readonly maxLength: number;
      readonly nullable: boolean;
      readonly ignored?: boolean;
    }
  | {
      readonly kind: "stringArray";
      readonly maxItems: number;
      readonly item: "glob" | "envName" | "fingerprint" | "callee";
      readonly nullable: boolean;
    };

export type ConfigValue = string | number | boolean | null | readonly string[];

export interface FlagDef {
  readonly name: string;
  readonly repeatable?: boolean;
  /** Shown in help: `--warn-below <pct>`. */
  readonly placeholder?: string;
}

export interface KeyDef {
  /** Dotted path, e.g. `thresholds.warnBelow`. */
  readonly path: string;
  readonly type: KeyType;
  readonly default: ConfigValue;
  /** Defaults that differ by context (02 §3.2 "context defaults"). */
  readonly contextDefault?: { readonly hook?: ConfigValue; readonly action?: ConfigValue };
  readonly flag?: FlagDef;
  readonly description: string;
  readonly since: string;
}

const SINCE = "0.1.0";
const GLOBS = (maxItems: number, nullable = false): KeyType => ({
  kind: "stringArray",
  maxItems,
  item: "glob",
  nullable,
});

/** Compact constructor for keys without a flag or context default. */
function key(path: string, type: KeyType, def: ConfigValue, description: string): KeyDef {
  return { path, type, default: def, description, since: SINCE };
}

const CORE_KEYS: readonly KeyDef[] = [
  {
    path: "$schema",
    type: { kind: "string", maxLength: 2048, nullable: false, ignored: true },
    default: null,
    description: "URL of the JSON Schema, for editors. Ignored by wouldfail.",
    since: SINCE,
  },
  {
    path: "mode",
    type: { kind: "enum", values: ["gate", "observe"] },
    default: "gate",
    contextDefault: { action: "observe" },
    flag: { name: "mode", placeholder: "gate|observe" },
    description: "`gate` fails on a bad verdict; `observe` reports and always exits 0.",
    since: SINCE,
  },
  {
    path: "failOn",
    type: { kind: "enum", values: ["fail", "warn"] },
    default: "fail",
    flag: { name: "fail-on", placeholder: "fail|warn" },
    description: "Lowest verdict that fails the run in gate mode.",
    since: SINCE,
  },
  key(
    "failOnUnmeasured",
    { kind: "boolean" },
    false,
    "Fail in gate mode, and block in the hook, when changed code gave nothing to measure.",
  ),
  {
    path: "thresholds.warnBelow",
    type: { kind: "percent" },
    default: 0.8,
    flag: { name: "warn-below", placeholder: "pct" },
    description: "Score below this is `warn`. `80` and `0.8` both mean 80%. Must be >= failBelow.",
    since: SINCE,
  },
  {
    path: "thresholds.failBelow",
    type: { kind: "percent" },
    default: 0.6,
    flag: { name: "fail-below", placeholder: "pct" },
    description: "Score below this is `fail`. `60` and `0.6` both mean 60%.",
    since: SINCE,
  },
  {
    path: "thresholds.minMutants",
    type: { kind: "int", min: 0, max: 1000 },
    default: 5,
    flag: { name: "min-mutants", placeholder: "n" },
    description: "Fewer scored mutants than this gives no score verdict.",
    since: SINCE,
  },
  key(
    "thresholds.fileFloor",
    { kind: "enum", values: ["warn", "fail", "off"] },
    "warn",
    "Verdict for a changed source file with scored mutants and none caught (PLAN §3.6.3).",
  ),
  {
    path: "runner",
    type: { kind: "enum", values: ["auto", "vitest", "jest", "pytest"] },
    default: "auto",
    flag: { name: "runner", placeholder: "auto|vitest|jest|pytest" },
    description: "Test runner. `auto` detects it per package.",
    since: SINCE,
  },
  {
    path: "cmd",
    type: { kind: "string", maxLength: 4096, nullable: true },
    default: null,
    flag: { name: "cmd", placeholder: "command" },
    description:
      "Custom test command. Excludes `runner` other than `auto`. Ignored from the working tree in hook and Action mode.",
    since: SINCE,
  },
  {
    path: "include",
    type: GLOBS(200),
    default: ["**"],
    flag: { name: "include", repeatable: true, placeholder: "glob" },
    description: "Only changed files matching these globs are mutated.",
    since: SINCE,
  },
  {
    path: "exclude",
    type: GLOBS(200),
    default: [],
    flag: { name: "exclude", repeatable: true, placeholder: "glob" },
    description: "Globs added to the built-in exclusions.",
    since: SINCE,
  },
  key(
    "testPatterns",
    GLOBS(200, true),
    null,
    "Globs that mark test files. Replaces the defaults when set.",
  ),
];

const OPERATOR_KEYS: readonly KeyDef[] = OPERATOR_CLASSES.map((name) => ({
  path: `operators.${name}`,
  type: { kind: "boolean" },
  default: true,
  description: `Generate \`${name}\` mutants.`,
  since: SINCE,
}));

const RUN_KEYS: readonly KeyDef[] = [
  {
    path: "maxMutants",
    type: { kind: "int", min: 1, max: 1000 },
    default: 50,
    flag: { name: "max-mutants", placeholder: "n" },
    description:
      "Most mutants per run (hard ceiling 1000, SEC-34). In hook mode `hook.maxMutants` applies.",
    since: SINCE,
  },
  key("maxMutantsPerLine", { kind: "int", min: 1, max: 8 }, 2, "Most mutants per changed line."),
  {
    path: "budget",
    type: { kind: "int", min: 10, max: 3600 },
    default: 300,
    flag: { name: "budget", placeholder: "sec" },
    description: "Wall-clock budget in seconds. In hook mode `hook.budget` applies.",
    since: SINCE,
  },
  {
    path: "concurrency",
    type: { kind: "intOrAuto", min: 1, max: 8 },
    default: "auto",
    flag: { name: "concurrency", placeholder: "n|auto" },
    description: "Parallel sandboxes.",
    since: SINCE,
  },
  {
    path: "seed",
    type: { kind: "uint32OrNull" },
    default: null,
    flag: { name: "seed", placeholder: "uint32" },
    description: "Sampling seed. Derived from the tree when unset.",
    since: SINCE,
  },
  {
    path: "selection",
    type: { kind: "enum", values: ["related", "all"] },
    default: "related",
    flag: { name: "selection", placeholder: "related|all" },
    description: "Run only related tests per mutant, or all of them.",
    since: SINCE,
  },
  key(
    "timeoutFactor",
    { kind: "number", min: 1, max: 20 },
    3,
    "A mutant times out after runner startup plus this many times its tests' baseline duration.",
  ),
  key(
    "minTimeout",
    { kind: "int", min: 1, max: 120 },
    2,
    "Smallest per-mutant timeout, in seconds.",
  ),
  key(
    "skipCalls",
    { kind: "stringArray", maxItems: 200, item: "callee", nullable: false },
    [],
    "Callee patterns (`metrics.*`) whose call statements are never mutated.",
  ),
  {
    path: "python",
    type: { kind: "string", maxLength: 4096, nullable: true },
    default: null,
    flag: { name: "python", placeholder: "path" },
    description: "Python interpreter. Detected when unset.",
    since: SINCE,
  },
];

const TAMPER_KEYS: readonly KeyDef[] = [
  ...TAMPER_RULES.map(
    (rule): KeyDef => ({
      path: `tamper.${rule}`,
      type: { kind: "enum", values: ["error", "warn", "off"] },
      default: TAMPER_DEFAULTS[rule],
      description: `Severity of tamper rule ${rule}.`,
      since: SINCE,
    }),
  ),
  key(
    "tamper.strictMocks",
    { kind: "boolean" },
    false,
    "Also flag pass-through spies on the module under test (T07, warn).",
  ),
  key(
    "tamper.excludePaths",
    GLOBS(200),
    [],
    "Test paths the tamper rules ignore (for repos that test test runners).",
  ),
  key(
    "tamper.allowSourceReads",
    GLOBS(200),
    [],
    "Paths tests may read as text without a T11 finding.",
  ),
  key(
    "equivalent",
    { kind: "stringArray", maxItems: 1000, item: "fingerprint", nullable: false },
    [],
    "Fingerprints of mutants known to be equivalent. Excluded from the score.",
  ),
];

const SANDBOX_KEYS: readonly KeyDef[] = [
  {
    path: "sandbox.copyIgnored",
    type: GLOBS(100),
    default: [],
    flag: { name: "copy-untracked", repeatable: true, placeholder: "glob" },
    description: "Ignored files to copy into sandboxes anyway (SEC-43).",
    since: SINCE,
  },
  key(
    "sandbox.git",
    { kind: "boolean" },
    false,
    "Give each sandbox its own fresh git repo (SEC-22).",
  ),
  {
    path: "env.pass",
    type: { kind: "stringArray", maxItems: 100, item: "envName", nullable: false },
    default: [],
    flag: { name: "pass-env", repeatable: true, placeholder: "NAME" },
    description:
      "Extra env var names (or `PREFIX_*` globs) passed to tests. Hard-denied names are rejected.",
    since: SINCE,
  },
];

const HOOK_KEYS: readonly KeyDef[] = [
  key(
    "hook.maxRounds",
    { kind: "int", min: 1, max: 3 },
    1,
    "Most blocks per episode. Values above 3 are clamped to 3 with WF-W101.",
  ),
  key("hook.maxMutants", { kind: "int", min: 1, max: 1000 }, 25, "`maxMutants` in hook mode."),
  key("hook.budget", { kind: "int", min: 10, max: 600 }, 120, "`budget` in hook mode, in seconds."),
  key("hook.notifyPass", { kind: "boolean" }, true, "Tell the agent when the check passes."),
  key("hook.subagents", { kind: "boolean" }, false, "Also check when a subagent stops."),
  key(
    "hook.guard",
    { kind: "enum", values: ["off", "ask"] },
    "off",
    "Pre-write guard (v0.2; only `off` and `ask` are accepted).",
  ),
  key(
    "hook.blockOn",
    { kind: "enum", values: ["warn", "fail"] },
    "warn",
    "Lowest verdict that blocks the agent.",
  ),
];

export const KEYS: readonly KeyDef[] = [
  ...CORE_KEYS,
  ...OPERATOR_KEYS,
  ...RUN_KEYS,
  ...TAMPER_KEYS,
  ...SANDBOX_KEYS,
  ...HOOK_KEYS,
];

export const KEY_BY_PATH: ReadonlyMap<string, KeyDef> = new Map(KEYS.map((k) => [k.path, k]));

/** Object-valued keys (`thresholds`, `operators`, ...): the non-leaf dotted paths. */
export const GROUPS: readonly string[] = [
  ...new Set(
    KEYS.flatMap((k) => {
      const parts = k.path.split(".");
      return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("."));
    }),
  ),
];

/** Keys that may also be set by a CLI flag. */
export const FLAG_KEYS: readonly KeyDef[] = KEYS.filter((k) => k.flag !== undefined);

export const FINGERPRINT_PATTERN = `^[^#]+#(${OPERATOR_CLASSES.join("|")})#[0-9a-f]{8}$`;
export const ENV_NAME_PATTERN = "^[A-Za-z_*][A-Za-z0-9_*]{0,127}$";
/**
 * A callee pattern's first segment is a plain name: `metrics.*` and `audit.log` are fine, but
 * `*`, `*.info` and `*foo` would match calls the user never named, so they are rejected
 * (PLAN §3.6.12 P2-W5, Phase 2 review M3, TC-CFG-026). At most 256 characters.
 */
export const CALLEE_PATTERN = "^(?=.{1,256}$)[A-Za-z_$][A-Za-z0-9_$]*(?:\\.[A-Za-z0-9_$*]+)*$";
export const CONFIG_SCHEMA_ID = "https://unpkg.com/wouldfail/schema/config.v1.json";
