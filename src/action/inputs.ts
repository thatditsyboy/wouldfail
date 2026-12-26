/**
 * Action inputs (PLAN §4.4 as amended: `badge-branch` ships per OQ-10, the override label is
 * v0.1.x per R-QA25/OQ-05, `github-token` is passed explicitly to report and badge only).
 *
 * The runner passes every `with:` key as `INPUT_<NAME>` (upper-cased, hyphens kept), declared or
 * not. An undeclared key is reported and never acted on, so no input can switch on a privileged
 * trigger (OQ-10, TC-ACT-002). Policy inputs are parsed with the CLI flag rules (same coercion,
 * same ranges), then filtered by `config/tighten.ts` against the base-ref policy (R-PM9).
 */
import { flagLayer } from "../config/flags.ts";
import type { ConfigLayer } from "../config/validate.ts";
import { WouldfailError } from "../core/errors.ts";
import type { Env } from "./io.ts";

export const MODES = ["precheck", "analyze", "report", "badge"] as const;
export type Mode = (typeof MODES)[number];

/** Every input action.yml declares. */
export const DECLARED_INPUTS = [
  "mode",
  "gate-mode",
  "fail-on",
  "warn-below",
  "fail-below",
  "min-mutants",
  "max-mutants",
  "budget",
  "fail-on-error",
  "annotations",
  "working-directory",
  "comment",
  "badge-branch",
  "github-token",
  "run-nonce",
] as const;
type InputName = (typeof DECLARED_INPUTS)[number];

/** Policy inputs → the CLI flag that carries the same value (and so the same validation). */
const POLICY_FLAGS: ReadonlyArray<readonly [InputName, string]> = [
  ["gate-mode", "mode"],
  ["fail-on", "fail-on"],
  ["warn-below", "warn-below"],
  ["fail-below", "fail-below"],
  ["min-mutants", "min-mutants"],
  ["max-mutants", "max-mutants"],
  ["budget", "budget"],
];

export interface Inputs {
  readonly mode: Mode;
  /** Policy values the workflow asked for, before the R-PM9 filter. */
  readonly policy: ConfigLayer;
  /** Input name per config path, for notices (`thresholds.failBelow` → `fail-below`). */
  readonly inputFor: ReadonlyMap<string, string>;
  readonly failOnError: boolean;
  readonly annotations: boolean;
  readonly workingDirectory: string;
  readonly comment: boolean;
  readonly badgeBranch: string;
  readonly token: string | null;
  /** report and badge: the analyze job's `run-nonce` output (P7-15); null when not passed. */
  readonly runNonce: string | null;
  /** `with:` keys action.yml does not declare: reported, never used. */
  readonly unknown: readonly string[];
}

function raw(env: Env, name: string): string | undefined {
  const value = env[`INPUT_${name.toUpperCase()}`];
  return value === undefined ? undefined : value.trim();
}

function present(env: Env, name: string): string | null {
  const value = raw(env, name);
  return value === undefined || value === "" ? null : value;
}

function bool(env: Env, name: InputName, fallback: boolean): boolean {
  const value = present(env, name);
  if (value === null) {
    return fallback;
  }
  if (value === "true" || value === "false") {
    return value === "true";
  }
  throw new WouldfailError(
    "WF-E201",
    `input ${name} must be true or false (got ${JSON.stringify(value.slice(0, 40))})`,
    `set \`${name}: true\` or \`${name}: false\` in the workflow`,
  );
}

function policyLayer(env: Env): { layer: ConfigLayer; inputFor: Map<string, string> } {
  const values: Record<string, string> = {};
  const byFlag = new Map<string, string>();
  for (const [input, flag] of POLICY_FLAGS) {
    const value = present(env, input);
    if (value !== null) {
      values[flag] = value;
      byFlag.set(flag, input);
    }
  }
  if (values["mode"] !== undefined && !["gate", "observe"].includes(values["mode"])) {
    throw new WouldfailError(
      "WF-E201",
      `input gate-mode must be observe or gate (got ${JSON.stringify(values["mode"].slice(0, 40))})`,
      "set `gate-mode: observe` or `gate-mode: gate`, or leave it unset",
    );
  }
  let layer: ConfigLayer;
  try {
    layer = flagLayer(values);
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      // Name the input, not the CLI flag that shares its validation.
      const message = error.message.replace(/--([a-z-]+)/, (_, flag: string) => {
        return `input ${byFlag.get(flag) ?? flag}`;
      });
      throw new WouldfailError("WF-E201", message, "fix the input in the workflow file");
    }
    throw error;
  }
  const inputFor = new Map<string, string>();
  const paths: Readonly<Record<string, string>> = {
    mode: "mode",
    "fail-on": "failOn",
    "warn-below": "thresholds.warnBelow",
    "fail-below": "thresholds.failBelow",
    "min-mutants": "thresholds.minMutants",
    "max-mutants": "maxMutants",
    budget: "budget",
  };
  for (const [flag, input] of byFlag) {
    const path = paths[flag];
    if (path !== undefined) {
      inputFor.set(path, input);
    }
  }
  return { layer, inputFor };
}

/** Undeclared `INPUT_*` names, lower-cased and sorted. */
export function unknownInputs(env: Env): string[] {
  const declared = new Set<string>(DECLARED_INPUTS.map((name) => name.toUpperCase()));
  return Object.keys(env)
    .filter((key) => key.startsWith("INPUT_") && !declared.has(key.slice("INPUT_".length)))
    .map((key) => key.slice("INPUT_".length).toLowerCase())
    .sort();
}

/** Parses the inputs. A missing or unknown `mode` and every malformed value is WF-E201. */
export function parseInputs(env: Env): Inputs {
  const mode = present(env, "mode");
  if (mode === null || !(MODES as readonly string[]).includes(mode)) {
    throw new WouldfailError(
      "WF-E201",
      mode === null
        ? "input mode is required"
        : `input mode must be one of ${MODES.join(", ")} (got ${JSON.stringify(mode.slice(0, 40))})`,
      "set `mode: analyze` (or precheck, report, badge) on the wouldfail step",
    );
  }
  const { layer, inputFor } = policyLayer(env);
  return {
    mode: mode as Mode,
    policy: layer,
    inputFor,
    failOnError: bool(env, "fail-on-error", false),
    annotations: bool(env, "annotations", true),
    workingDirectory: present(env, "working-directory") ?? ".",
    comment: bool(env, "comment", true),
    badgeBranch: present(env, "badge-branch") ?? "wouldfail-data",
    token: present(env, "github-token"),
    runNonce: present(env, "run-nonce"),
    unknown: unknownInputs(env),
  };
}
