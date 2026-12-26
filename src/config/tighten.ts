/**
 * Action inputs may only tighten the base-ref policy (R-PM9, premortem M17, OQ-22).
 *
 * In the Action, inputs come from the PR's own workflow file, so the PR can edit them. An input
 * applies only when it is at least as strict as the value the base ref's config gives; a looser
 * one is dropped, and the caller reports it with a `WF-W206` notice and one `T08.input` finding.
 *
 * "Stricter" per key:
 * - `mode`: `gate` over `observe`; `failOn`: `warn` over `fail`; `thresholds.fileFloor`:
 *   `fail` over `warn` over `off`.
 * - `thresholds.warnBelow`, `thresholds.failBelow`: higher is stricter.
 * - `thresholds.minMutants`: lower is stricter (fewer scored mutants still get a score verdict).
 * - `maxMutants`, `budget`: higher is stricter (lowering either checks less of the change, P2-W5).
 * Any other key cannot be compared, so an input for it never applies.
 */
import type { ConfigValue } from "./schema.ts";
import type { ConfigLayer } from "./validate.ts";

type Direction = "higher" | "lower" | readonly string[];

/** Keys an Action input may set, with what "stricter" means for each. Ranked lists go loose → strict. */
export const TIGHTENING: Readonly<Record<string, Direction>> = Object.freeze({
  mode: ["observe", "gate"],
  failOn: ["fail", "warn"],
  "thresholds.fileFloor": ["off", "warn", "fail"],
  "thresholds.warnBelow": "higher",
  "thresholds.failBelow": "higher",
  "thresholds.minMutants": "lower",
  maxMutants: "higher",
  budget: "higher",
});

export interface LoosenedInput {
  /** Dotted config path, e.g. `thresholds.failBelow`. */
  readonly path: string;
  /** The value the input asked for. */
  readonly input: ConfigValue;
  /** The base-ref value that applies instead. */
  readonly base: ConfigValue;
}

export interface Tightened {
  /** Inputs that apply: each is at least as strict as the base value. */
  readonly accepted: ConfigLayer;
  /** Inputs that were dropped, sorted by path. */
  readonly loosened: readonly LoosenedInput[];
}

/** -1: `a` is looser than `b`; 0: equal; 1: stricter. `null`: not comparable. */
export function compareStrictness(path: string, a: ConfigValue, b: ConfigValue): -1 | 0 | 1 | null {
  const direction = TIGHTENING[path];
  if (direction === undefined) {
    return null;
  }
  if (typeof direction !== "string") {
    const ia = typeof a === "string" ? direction.indexOf(a) : -1;
    const ib = typeof b === "string" ? direction.indexOf(b) : -1;
    return ia < 0 || ib < 0 ? null : (Math.sign(ia - ib) as -1 | 0 | 1);
  }
  if (typeof a !== "number" || typeof b !== "number") {
    return null;
  }
  const sign = Math.sign(a - b) as -1 | 0 | 1;
  return direction === "higher" ? sign : ((-sign || 0) as -1 | 0 | 1);
}

/**
 * Splits input values into the ones that apply and the ones that would loosen the base policy.
 * `base` holds the effective base-ref value of every key (config file, context default or
 * built-in default), as `ResolvedConfig.values` does when resolved with no inputs.
 */
export function tightenOnly(
  base: ReadonlyMap<string, ConfigValue>,
  inputs: ConfigLayer,
): Tightened {
  const accepted = new Map<string, ConfigValue>();
  const loosened: LoosenedInput[] = [];
  for (const [path, value] of inputs) {
    const baseValue = base.get(path) ?? null;
    const order = compareStrictness(path, value, baseValue);
    if (order === null || order < 0) {
      loosened.push({ path, input: value, base: baseValue });
    } else {
      accepted.set(path, value);
    }
  }
  loosened.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { accepted, loosened };
}
