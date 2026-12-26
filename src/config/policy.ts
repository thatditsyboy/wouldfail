/**
 * The effective config and where it came from (02 §3.2, SEC-61, R5, R10, FR-80).
 *
 * - CLI: the working-tree config, or `--config <path>`, or `--policy-from <ref>`.
 * - Hook and Action: the config is read from the **base ref**. The working-tree config is still
 *   parsed (best effort) so a policy change can be reported, but none of its values apply
 *   (TC-CFG-013, TC-CFG-015). A working-tree `cmd` never runs in these contexts.
 * - Precedence: flags > config file > context defaults > built-in defaults.
 */
import { type Advisory, WouldfailError } from "../core/errors.ts";
import type { Context } from "../core/types.ts";
import {
  type ConfigReader,
  type DiscoveredConfig,
  discoverConfig,
  loadExplicitConfig,
} from "./discover.ts";
import { type ConfigValue, KEYS } from "./schema.ts";
import { compareStrictness } from "./tighten.ts";
import { type ConfigLayer, validateConfig } from "./validate.ts";

export type PolicySource = "worktree" | "base" | "file" | "defaults";

export interface ResolveInput {
  readonly context: Context;
  /** Root of the working tree. */
  readonly worktree: ConfigReader;
  /** Base-ref reader: required in hook and Action context, and for `--policy-from`. */
  readonly base: ConfigReader | null;
  /** `--config <path>` with its bytes (`null` when missing). */
  readonly explicit: { readonly path: string; readonly bytes: Buffer | null } | null;
  readonly flags: ConfigLayer;
  /** `--no-strict-baseline` (R10: local CLI only). */
  readonly noStrictBaseline: boolean;
}

export interface ResolvedConfig {
  /** Every key's effective value, keyed by dotted path. Thresholds are fractions. */
  readonly values: ReadonlyMap<string, ConfigValue>;
  readonly policySource: PolicySource;
  /** The file the policy came from, as shown to users (`main:wouldfail.config.json`). */
  readonly policyFile: string | null;
  readonly advisories: readonly Advisory[];
  /** Hook/Action/policy-from: the working tree sets policy that differs from the base. */
  readonly policyChanged: boolean;
  /** Hook/Action/policy-from: working-tree keys that were ignored because policy is the base's. */
  readonly ignoredWorktreeKeys: readonly string[];
  /**
   * Baseline twice (R10, R-WD3). Not a config key: only a local `--no-strict-baseline` turns it
   * off; hook and Action mode ignore that flag with a WF-W206 notice (TC-EXE-014).
   */
  readonly strictBaseline: boolean;
}

interface Loaded {
  readonly found: DiscoveredConfig;
  readonly layer: ConfigLayer;
  readonly advisories: readonly Advisory[];
}

function load(found: DiscoveredConfig): Loaded {
  if (found.raw === undefined) {
    return { found, layer: new Map(), advisories: [] };
  }
  const { layer, advisories } = validateConfig(found.raw, found.origin);
  return { found, layer, advisories };
}

/** The working tree's own policy, parsed only to compare against the base. Never throws. */
function worktreeForComparison(reader: ConfigReader): ConfigLayer | "invalid" {
  try {
    return load(discoverConfig(reader)).layer;
  } catch {
    return "invalid";
  }
}

function sameLayer(a: ConfigLayer, b: ConfigLayer): boolean {
  if (a.size !== b.size) {
    return false;
  }
  return [...a].every(([key, value]) => JSON.stringify(b.get(key)) === JSON.stringify(value));
}

const HOOK_MAPPED: Readonly<Record<string, string>> = {
  maxMutants: "hook.maxMutants",
  budget: "hook.budget",
};

function effectiveValue(path: string, input: ResolveInput, file: ConfigLayer): ConfigValue {
  const def = KEYS.find((k) => k.path === path);
  if (def === undefined) {
    throw new WouldfailError("WF-E401", `internal error: unknown config path ${path}`);
  }
  if (input.flags.has(path)) {
    const flag = input.flags.get(path) ?? null;
    if (input.context !== "action") {
      return flag;
    }
    // R-PM9: in Action mode a value from outside the base ref applies only if it tightens the
    // base policy. The Action filters its inputs first (config/tighten.ts) and reports the rest;
    // this is the backstop for every other caller.
    const fallback = effectiveValue(path, { ...input, flags: new Map() }, file);
    return (compareStrictness(path, flag, fallback) ?? -1) >= 0 ? flag : fallback;
  }
  const hookKey = HOOK_MAPPED[path];
  if (input.context === "hook" && hookKey !== undefined) {
    return effectiveValue(hookKey, input, file);
  }
  if (file.has(path)) {
    return file.get(path) ?? null;
  }
  const contextual = input.context === "cli" ? undefined : def.contextDefault?.[input.context];
  return contextual ?? def.default;
}

function crossCheck(values: ReadonlyMap<string, ConfigValue>, flags: ConfigLayer): void {
  const warn = values.get("thresholds.warnBelow");
  const failBelow = values.get("thresholds.failBelow");
  if (typeof warn === "number" && typeof failBelow === "number" && warn < failBelow) {
    const viaFlag = flags.has("thresholds.warnBelow") || flags.has("thresholds.failBelow");
    throw new WouldfailError(
      viaFlag ? "WF-E201" : "WF-E204",
      `thresholds.warnBelow (${Math.round(warn * 100)}%) must be at least thresholds.failBelow (${Math.round(failBelow * 100)}%)`,
      "raise `thresholds.warnBelow` (`--warn-below`) or lower `thresholds.failBelow` (`--fail-below`)",
    );
  }
  const cmd = values.get("cmd");
  const runner = values.get("runner");
  if (cmd !== null && cmd !== undefined && runner !== "auto") {
    throw new WouldfailError(
      flags.has("cmd") || flags.has("runner") ? "WF-E201" : "WF-E204",
      `cmd and runner ${JSON.stringify(runner)} are mutually exclusive`,
      'remove `"runner"` (or `--runner`) when you set `"cmd"` (or `--cmd`)',
    );
  }
}

function pickSource(input: ResolveInput): { loaded: Loaded; source: PolicySource } {
  const fromBase = input.context !== "cli" || input.base !== null;
  if (fromBase) {
    if (input.base === null) {
      throw new WouldfailError(
        "WF-E401",
        "internal error: no base-ref reader for a base-ref policy",
      );
    }
    const loaded = load(discoverConfig(input.base));
    return { loaded, source: loaded.found.file === null ? "defaults" : "base" };
  }
  if (input.explicit !== null) {
    return {
      loaded: load(loadExplicitConfig(input.explicit.path, input.explicit.bytes)),
      source: "file",
    };
  }
  const loaded = load(discoverConfig(input.worktree));
  return { loaded, source: loaded.found.file === null ? "defaults" : "worktree" };
}

export function resolveConfig(input: ResolveInput): ResolvedConfig {
  const { loaded, source } = pickSource(input);
  const values = new Map<string, ConfigValue>();
  for (const def of KEYS) {
    if (def.path !== "$schema") {
      values.set(def.path, effectiveValue(def.path, input, loaded.layer));
    }
  }
  // R10: the baseline runs twice everywhere; only a local --no-strict-baseline turns it off.
  const strictBaseline = input.context !== "cli" || !input.noStrictBaseline;
  crossCheck(values, input.flags);
  let policyChanged = false;
  let ignored: string[] = [];
  if (input.base !== null) {
    const mine = worktreeForComparison(input.worktree);
    policyChanged = mine === "invalid" || !sameLayer(mine, loaded.layer);
    ignored =
      mine === "invalid"
        ? []
        : [...mine.keys()]
            .filter((k) => JSON.stringify(mine.get(k)) !== JSON.stringify(loaded.layer.get(k)))
            .sort();
  }
  return {
    values,
    policySource: source,
    policyFile: loaded.found.file === null ? null : loaded.found.origin,
    advisories: loaded.advisories,
    policyChanged,
    ignoredWorktreeKeys: ignored,
    strictBaseline,
  };
}
