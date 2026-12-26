/**
 * Canaries (SEC-63a, R-PM1, R-PM2 as ruled in PLAN §3.6.21, P3-W1 and P3-W2). They must each
 * end `survived` with load proof, a passed test and parsed results; anything else is WF-E312.
 * They never appear in `mutants[]` or the score.
 *
 * - **Count and kinds.** `2 + 1 per 10 mutants` (at most 12): text canaries, which edit every
 *   mutated anchor of every file in one run with a transpile-surviving, behaviour-preserving
 *   edit, one per edited file a partner was drawn from (PE-54), and statement canaries (`void 0;`
 *   at their partner's probe site), at least one in a pool of two or more.
 * - **Partners (PE-43).** Each canary has a partner mutant of its pool, drawn by CSPRNG; it runs
 *   the partner's test list, so it never shows a list no mutant of the pool runs.
 * - **Placement.** Shuffled with the pool's mutants by a per-run CSPRNG (never the seed or anything
 *   in the repository), one canary and its partner in the last quarter (`shufflePool`), so a test
 *   that counts its runs or changes behaviour after a while meets a canary (B1).
 * - **Shape.** A canary run is built exactly like a mutant run (`runAttempt`): same env shape,
 *   marker form, argv form and proof files.
 */
import type { Classified } from "../core/run-types.ts";
import { isTypeScript } from "../lang/js/parse.ts";
import type { Sandbox } from "../sandbox/space.ts";
import { uniform } from "./canary-placement.ts";
import {
  type CanaryKind,
  type ProbePlanResult,
  statementCanaryBytes,
  textCanaryBytes,
} from "./js-package.ts";
import { type Planned, runAttempt, type Write } from "./run-attempt.ts";
import type { Job, Run } from "./run-context.ts";

export interface Canary {
  readonly kind: CanaryKind;
  /** The selection and timeout the canary run uses. */
  readonly planned: Planned;
  readonly writes: readonly Write[];
}

export interface CanaryResult {
  readonly kind: CanaryKind;
  readonly passed: boolean;
  readonly classified: Classified;
  /** Failed with a kill M-08 confirms (contention), so it gets one serial re-run. */
  readonly suspicious: boolean;
}

/**
 * PE-50, the shared rule for every text canary (pools, further pool, drain, serial; canary-lists
 * draws its text partner from these): the planned mutants a text canary may take its argv, test
 * list and timeout from. Its own file got a text edit, and it has a selection of its own (the
 * tests the baseline saw reach its line), so an honest run of that list loads an edited file.
 * `wholeCommand` (a `--cmd` job, FR-26): no mutant has a selection, because every run executes the
 * whole command, which loads every edited file; there a mutant in an edited file carries it. It is
 * tied to the job's mode, never to an empty list: in a job with selection that means uncovered.
 */
export function textCanaryCarriers(
  planned: readonly Planned[],
  editedFiles: ReadonlySet<string>,
  wholeCommand = false,
): Planned[] {
  return planned.filter(
    (p) => editedFiles.has(p.mutant.file) && (wholeCommand || p.selection.tests.length > 0),
  );
}

/**
 * PE-55: the mutants of a pool that can carry its text canary (`textCanaryCarriers` over the
 * files the text edit really changes), for `assignPartners` to draw the first partner from.
 */
export function poolCarriers(
  run: Run,
  job: Job,
  plan: ProbePlanResult,
  planned: readonly Planned[],
): Planned[] {
  const edited = new Set(textWrites(run, job, plan, planned).map((w) => w.file.path));
  return textCanaryCarriers(planned, edited, typeof job.cmd === "string");
}

/** The text canary's edits: every mutated anchor of every planned file that takes one. */
function textWrites(
  run: Run,
  job: Job,
  plan: ProbePlanResult,
  planned: readonly Planned[],
): Write[] {
  const writes: Write[] = [];
  const byFile = new Map<string, Planned[]>();
  for (const p of planned) {
    byFile.set(p.mutant.file, [...(byFile.get(p.mutant.file) ?? []), p]);
  }
  for (const [path, list] of [...byFile].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const file = plan.files.get(path);
    if (file === undefined) {
      continue;
    }
    // `(0, x)` is rejected by a type check (TS2695): only where nothing type-checks the file.
    const wrap = !isTypeScript(path) || job.resolved?.runner === "vitest";
    const bytes = textCanaryBytes(
      file,
      list.map((p) => p.mutant.anchor),
      wrap,
      run.env.load,
    );
    if (bytes !== null) {
      writes.push({ file, bytes });
    }
  }
  return writes;
}

/**
 * PE-54: the text canaries of one pool, by partner index. Every edited file with at least one
 * drawn partner that carries (PE-50) gets one text canary, at one of those partners drawn with
 * the CSPRNG, so a test that reads its own file's text always meets an edit when a canary was
 * drawn from that file. Each carries the same edit of every file (P4-D14) and its partner's list
 * (PE-43), never a union. A pool of 2 or more canaries keeps at least one statement canary. The
 * timeout is only the wall-clock cap (no test sees it): the longest, as the canary edits every file.
 */
function textCanaries(
  run: Run,
  job: Job,
  plan: ProbePlanResult,
  planned: readonly Planned[],
  partners: readonly Planned[],
): Map<number, Canary> {
  const out = new Map<number, Canary>();
  const writes = textWrites(run, job, plan, planned);
  const byFile = new Set(planned.map((p) => p.mutant.file));
  const edited = new Set(writes.map((w) => w.file.path));
  const unedited = [...byFile].filter((path) => !edited.has(path));
  if (unedited.length > 0) {
    run.deps.logger.event("phase.done", { phase: "text-canary-uncovered", files: unedited });
  }
  if (writes.length === 0) {
    return out;
  }
  const carriers = new Set(textCanaryCarriers(partners, edited, typeof job.cmd === "string"));
  const slots = new Map<string, number[]>();
  partners.forEach((p, i) => {
    if (carriers.has(p)) {
      slots.set(p.mutant.file, [...(slots.get(p.mutant.file) ?? []), i]);
    }
  });
  const chosen: number[] = [];
  for (const [, list] of [...slots].sort(([a], [b]) => (a < b ? -1 : 1))) {
    chosen.push(list[uniform(run, list.length - 1)] as number);
  }
  if (partners.length >= 2 && chosen.length === partners.length) {
    chosen.splice(uniform(run, chosen.length - 1), 1);
  }
  const timeoutMs = Math.max(...planned.map((p) => p.timeoutMs));
  for (const i of chosen) {
    out.set(i, { kind: "text", planned: { ...(partners[i] as Planned), timeoutMs }, writes });
  }
  return out;
}

/** A statement canary at its partner's probe site (the file header without one), PE-43. */
function statementCanary(run: Run, plan: ProbePlanResult, partner: Planned): Canary | null {
  const file = plan.files.get(partner.mutant.file);
  if (file === undefined) {
    return null;
  }
  const site = plan.sites.get(plan.siteOf.get(partner.mutant.id) ?? -1)?.offset ?? file.headerAt;
  return {
    kind: "statement",
    planned: partner,
    writes: [{ file, bytes: statementCanaryBytes(file, site, run.env.load) }],
  };
}

/**
 * One canary per partner (PE-43): a text canary for each edited file a carrying partner was drawn
 * from (PE-50, PE-54), the rest statement canaries at their partner's site. A canary's `planned` is its partner's (the
 * selection, and the mutant whose site a statement canary edits), so every list a canary shows is
 * one a mutant of the same pool runs, and edit and list always belong to the same mutant.
 */
export function planCanaries(
  run: Run,
  job: Job,
  plan: ProbePlanResult,
  planned: readonly Planned[],
  partners: readonly Planned[],
): Canary[] {
  if (planned.length === 0 || partners.length === 0) {
    return [];
  }
  const nonce = run.random(4).readUInt32BE(0);
  // The nonce is printed under --debug only; the JSON carries just {count, passed} (N-PM-34).
  run.deps.logger.event("phase.done", { phase: "canary-nonce", nonce });
  const texts = textCanaries(run, job, plan, planned, partners);
  const out: Canary[] = [];
  partners.forEach((partner, i) => {
    const canary = texts.get(i) ?? statementCanary(run, plan, partner);
    if (canary !== null) {
      out.push(canary);
    }
  });
  return out;
}

/** One canary run in `sandbox`, at the canary's T or (a confirmation re-run) at `timeoutMs`. */
export async function runCanary(
  run: Run,
  job: Job,
  sandbox: Sandbox,
  canary: Canary,
  baselinePassed: ReadonlySet<string>,
  timeoutMs: number = canary.planned.timeoutMs,
): Promise<CanaryResult> {
  const p = canary.planned;
  const attempt = await runAttempt(run, job, sandbox, canary.writes, p, timeoutMs, baselinePassed);
  const mode = job.cmd === null ? "runner" : "cmd";
  const passed = run.deps.classifier.canaryPassed(attempt.classified, attempt.observation, mode);
  const { status, statusReason } = attempt.classified;
  run.deps.logger.event("phase.done", {
    phase: `canary-${canary.kind}`,
    file: p.mutant.file,
    status,
    reason: statusReason,
    passed,
  });
  const context = {
    startedDirty: false,
    output: attempt.observation.output,
    contention: attempt.observation.contention === true,
  };
  const suspicious = !passed && run.deps.classifier.needsConfirmation(attempt.classified, context);
  return { kind: canary.kind, passed, classified: attempt.classified, suspicious };
}

const HOW: Readonly<Record<string, string>> = {
  "test-failed": "a test failed",
  "load-error": "a test file failed to load",
  crash: "the runner crashed",
  "resource-limit": "a resource cap was hit",
};

/**
 * Review delta m2: name the canary kinds that died and how, instead of guessing a cause. A text
 * canary killed by a failing test can mean tests that read source text or tests that react to
 * the run order; the message says which canary died and leaves the reading to the hint.
 */
export function failedKinds(
  done: ReadonlyArray<Pick<CanaryResult, "passed" | "classified"> & { readonly kind: string }>,
): string {
  const failed = done
    .filter((r) => !r.passed)
    .map((r) => {
      const reason = r.classified.statusReason ?? r.classified.status;
      const how = HOW[reason] ?? (r.classified.status === "timeout" ? "it timed out" : reason);
      return `${r.kind} canary: ${how}`;
    });
  return `failed: ${[...new Set(failed)].join(", ")}`;
}
