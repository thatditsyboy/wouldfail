/**
 * The verdict settings a report needs, read from the resolved config (02 §3.2): mode, `failOn`,
 * thresholds (fractions), the file floor and the caps. Hook mode reads `hook.maxMutants` and
 * `hook.budget` in place of the top-level keys.
 */
import type { ConfigValue } from "../config/schema.ts";
import type { FileFloorSetting } from "../core/report-types.ts";
import type { Context } from "../core/types.ts";
import type { Mode } from "./exit.ts";

export interface ReportSettings {
  readonly mode: Mode;
  readonly failOn: "fail" | "warn";
  readonly failOnUnmeasured: boolean;
  readonly thresholds: {
    /** Fractions 0..1. */
    readonly warnBelow: number;
    readonly failBelow: number;
    readonly minMutants: number;
    readonly fileFloor: FileFloorSetting;
  };
  readonly caps: {
    readonly maxMutants: number;
    readonly maxMutantsPerLine: number;
    readonly budgetSec: number;
  };
}

function num(values: ReadonlyMap<string, ConfigValue>, key: string, fallback: number): number {
  const value = values.get(key);
  return typeof value === "number" ? value : fallback;
}

function pick<T extends string>(
  values: ReadonlyMap<string, ConfigValue>,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = values.get(key);
  return allowed.find((a) => a === value) ?? fallback;
}

/** Settings from `ResolvedConfig.values`; the defaults are the config v1 defaults. */
export function reportSettings(
  values: ReadonlyMap<string, ConfigValue>,
  context: Context,
): ReportSettings {
  const hook = context === "hook";
  return {
    mode: pick(values, "mode", ["gate", "observe"], context === "action" ? "observe" : "gate"),
    failOn: pick(values, "failOn", ["fail", "warn"], "fail"),
    failOnUnmeasured: values.get("failOnUnmeasured") === true,
    thresholds: {
      warnBelow: num(values, "thresholds.warnBelow", 0.8),
      failBelow: num(values, "thresholds.failBelow", 0.6),
      minMutants: num(values, "thresholds.minMutants", 5),
      fileFloor: pick(values, "thresholds.fileFloor", ["warn", "fail", "off"], "warn"),
    },
    caps: {
      maxMutants: num(values, hook ? "hook.maxMutants" : "maxMutants", hook ? 25 : 50),
      maxMutantsPerLine: num(values, "maxMutantsPerLine", 2),
      budgetSec: num(values, hook ? "hook.budget" : "budget", hook ? 120 : 300),
    },
  };
}
