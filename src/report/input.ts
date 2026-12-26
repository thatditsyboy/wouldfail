/**
 * What the `run` command hands `buildReport` (report/model.ts). Plain data, so the command can
 * build it from the pipeline and tests can build it from fixtures.
 */
import type { MutantPlan, MutantStatus, UncoveredLine } from "../core/mutant-types.ts";
import type {
  PolicySource,
  ReportChangedTest,
  ReportPackage,
  ReportTiming,
  Verdict,
} from "../core/report-types.ts";
import type { Context, RangeInfo, ScopeResult } from "../core/types.ts";
import type { AnalysisFailureInput, CauseInput } from "../score/causes.ts";
import type { ReportSettings } from "../score/settings.ts";
import type { TamperFindingInput } from "./tamper.ts";

/** What generation produced (`ChangePlan` from the pipeline fits this shape). */
export interface GenerationInput {
  readonly plan: MutantPlan;
  readonly parseErrors: ReadonlyArray<{ readonly path: string; readonly message: string }>;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly mutants: number;
    readonly uncovered: readonly UncoveredLine[];
    /** A changed line holds code that runs (PE-28); absent means it may. */
    readonly executable?: boolean;
    readonly reason: string | null;
  }>;
}

/** The classified result of one selected mutant (02 §2.8). */
export interface MutantOutcome {
  readonly status: MutantStatus;
  readonly statusReason: string | null;
  /** Repo-relative package root that ran it. */
  readonly package: string;
  /** Selected tests: files for JS, node IDs for pytest. */
  readonly tests: readonly string[];
  /** Probe-attributed tests. */
  readonly coveringTests: readonly string[];
  readonly killedBy: string | null;
  /** Already redacted by the env module. */
  readonly failureMessage: string | null;
  readonly durationMs: number;
  /** No-bail spec §4: set by `--no-bail` runs; absent means the default (bail) run. */
  readonly failingTests?: readonly string[] | null;
  readonly failingTestsComplete?: boolean | null;
  /** Run as a PR-3A-12 escalation (a `plan.reserve` mutant). */
  readonly escalated?: boolean;
}

export interface ExecutionInput {
  /** By mutant id; only ids in `plan.dispatch` are read. A missing id is `not-run`/`aborted`. */
  readonly outcomes: ReadonlyMap<string, MutantOutcome>;
  readonly canaries: { readonly count: number; readonly passed: number };
  readonly anomalies: number;
  /** Changed source files no selected test reaches (P4-R2), from the selection step. */
  readonly noCoveringTests: readonly string[];
  /**
   * Why escalation waves were dropped (out of time, or a check break that did not finish), for
   * the WF-W210 wording only; absent when none was. Their mutants are P4-D15 unknowns.
   */
  readonly droppedWhy?: ReadonlyArray<"time" | "canary" | "no-site">;
}

export interface ReportInput {
  readonly context: Context;
  readonly settings: ReportSettings;
  /**
   * P4-D15: the decision this context makes from a measured verdict, as a comparable word. The
   * hook passes `hookBlocks` at its `hook.blockOn`; absent, the gate exit under `failOn`.
   */
  readonly decision?: (verdict: Verdict) => string;
  readonly range: RangeInfo;
  readonly policySource: PolicySource;
  readonly concurrency: number;
  readonly environment: {
    /** `node 22.18.0`; any path is reduced to its last segment (OQ-06). */
    readonly node: string;
    readonly python: string | null;
    readonly pythonVersion: string | null;
    readonly platform: string;
    readonly packages: readonly ReportPackage[];
  };
  readonly scope: ScopeResult;
  /** Null when the run stopped before generation (scope cannot-measure, OQ-02). */
  readonly generation: GenerationInput | null;
  /**
   * WF-E322 per file with its class and T08 finding. Parse errors in `generation` that have no
   * entry here are class `repo` with no finding.
   */
  readonly analysisFailures?: readonly AnalysisFailureInput[];
  /** Null when no mutant ran (stopped by a cause before or at the baseline). */
  readonly execution: ExecutionInput | null;
  /** The canary tally of a run that stopped with an error (WF-E312 included, N-PM-34, m1). */
  readonly canaries?: { readonly count: number; readonly passed: number };
  /** The tamper engine's findings (Phase 5); empty until it lands. */
  readonly tamper: readonly TamperFindingInput[];
  /** True once the tamper engine merges the scope findings itself (TC-TMP-819). */
  readonly tamperIncludesScopeFindings?: boolean;
  /** Test cases the change added or modified, from the tamper engine (`run.changedTests`). */
  readonly changedTests?: readonly ReportChangedTest[];
  /** Cannot-measure errors the pipeline hit (WF-E3xx), with R-PM4 cause data. */
  readonly errors: readonly CauseInput[];
  /** ISO-8601 UTC. */
  readonly startedAt: string;
  /** `--no-bail` was in effect: covering tests are not capped and failing tests are listed. */
  readonly noBail?: boolean;
  /**
   * The run's redactor (env/redact.ts): applied to every free-text field before any cap or
   * sanitising (TC-SEC-124, `redact-input.ts`). Absent only in tests of pure rendering.
   */
  readonly redact?: (text: string) => string;
  /** Advisories the report carries (WF-W209); the hook replaces them with its own. */
  readonly notices?: ReadonlyArray<{ readonly code: string; readonly message: string }>;
  readonly timing: Omit<ReportTiming, "perMutantMs">;
}
