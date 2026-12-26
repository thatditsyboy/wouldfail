/**
 * `mode: report` (02 §2.13, SEC-06/07/08/16, R2, R-PM8, FR-61, FR-65, FR-69).
 *
 * Runs in its own job with `pull-requests: write` and `actions: read`, no checkout, and starts no
 * process (TC-SEC-026). Everything it decides comes from trusted data:
 * - the PR number and head SHA from the event, the PR's current head and file list from the API;
 * - the analyze job's conclusion from the API (R-PM8): the artifact and outputs come from inside
 *   the PR's own job and are advisory, so a failed or cancelled analyze job never shows a pass;
 * - the artifact only after strict validation (SEC-06); results for files outside the PR are
 *   dropped and counted (SEC-08).
 * It upserts one sticky comment authored by the workflow's bot identity (SEC-16), never deletes
 * one, never replaces a newer result with a stale one (SEC-07), and never fails on the verdict.
 */
import { WouldfailError } from "../core/errors.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { type ArtifactResult, RESULTS_DIR, readArtifact } from "./artifact.ts";
import { type WorkflowLog, writeSummary } from "./commands.ts";
import {
  type JobState,
  type RenderContext,
  renderFixed,
  renderReport,
  STICKY_MARKER,
} from "./comment.ts";
import { type ActionEvent, readEvent, requireEvent } from "./event.ts";
import { GitHubApi } from "./github.ts";
import type { Inputs } from "./inputs.ts";
import type { ActionIo } from "./io.ts";
import { nonceProblem } from "./results-file.ts";

/** The identity `GITHUB_TOKEN` writes as. Only its comments can be the sticky one (SEC-16). */
export const BOT_LOGIN = "github-actions[bot]";

type Json = Readonly<Record<string, unknown>>;
const asObj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;

async function prState(api: GitHubApi, event: ActionEvent, number: number) {
  const repo = `/repos/${event.owner}/${event.repo}`;
  const pr = await api.request("GET", `${repo}/pulls/${number}`);
  const head = asObj(asObj(pr.body)?.["head"])?.["sha"];
  if (pr.status !== 200 || typeof head !== "string") {
    throw new WouldfailError(
      "WF-E401",
      `the GitHub API answered ${pr.status} for the pull request`,
    );
  }
  const files = new Set<string>();
  for (const item of await api.list(`${repo}/pulls/${number}/files`)) {
    for (const key of ["filename", "previous_filename"]) {
      const name = asObj(item)?.[key];
      if (typeof name === "string") {
        files.add(name);
      }
    }
  }
  return { currentHead: head, files };
}

/** The analyze job's conclusion in this run attempt (R-PM8). Unknown unless the API says so. */
export async function analyzeConclusion(api: GitHubApi, event: ActionEvent): Promise<JobState> {
  if (!/^\d+$/.test(event.runId) || !/^\d+$/.test(event.runAttempt)) {
    return "unknown";
  }
  const path = `/repos/${event.owner}/${event.repo}/actions/runs/${event.runId}/attempts/${event.runAttempt}/jobs`;
  const response = await api.request("GET", `${path}?per_page=100`);
  const jobs = asObj(response.body)?.["jobs"];
  if (response.status !== 200 || !Array.isArray(jobs)) {
    return "unknown";
  }
  const analyze = jobs.map(asObj).filter((j) => j !== null && j["name"] === "analyze");
  if (analyze.length === 0) {
    return "unknown";
  }
  const states = analyze.map((j) => (j?.["status"] === "completed" ? j["conclusion"] : "pending"));
  for (const state of ["cancelled", "failure", "skipped"] as const) {
    if (states.includes(state)) {
      return state;
    }
  }
  return states.every((s) => s === "success") ? "success" : "unknown";
}

/** Drops results for paths the PR does not change (SEC-08). */
export function confine(
  report: ReportV1,
  files: ReadonlySet<string>,
): { report: ReportV1; dropped: number } {
  const mutants = report.mutants.filter((m) => files.has(m.file));
  const tamper = report.tamper.filter((t) => files.has(t.file));
  const dropped = report.mutants.length - mutants.length + report.tamper.length - tamper.length;
  return { report: dropped === 0 ? report : { ...report, mutants, tamper }, dropped };
}

/** FR-69: nothing to check = no in-scope source change, no tamper finding, no error. */
export function nothingToCheck(report: ReportV1): boolean {
  return (
    report.summary.verdict !== "error" &&
    report.tamper.length === 0 &&
    !report.files.some((f) => f.role === "source")
  );
}

interface Sticky {
  readonly id: number;
  readonly head: string | null;
}

async function findSticky(
  api: GitHubApi,
  event: ActionEvent,
  number: number,
): Promise<Sticky | null> {
  const comments = await api.list(`/repos/${event.owner}/${event.repo}/issues/${number}/comments`);
  for (const item of comments) {
    const comment = asObj(item);
    const user = asObj(comment?.["user"]);
    const body = comment?.["body"];
    const id = comment?.["id"];
    if (
      user?.["login"] === BOT_LOGIN &&
      user["type"] === "Bot" &&
      typeof body === "string" &&
      body.startsWith(STICKY_MARKER) &&
      typeof id === "number"
    ) {
      return { id, head: /<!-- wouldfail:head ([0-9a-f]{40}) -->/.exec(body)?.[1] ?? null };
    }
  }
  return null;
}

interface Bodies {
  readonly body: string;
  readonly summary: string;
  readonly quiet: boolean;
}

function bodies(
  artifact: ArtifactResult,
  ctx: RenderContext,
  files: ReadonlySet<string>,
  headSha: string,
  binding: { readonly nonce: string | null; readonly runId: string },
  log: WorkflowLog,
): Bodies {
  const { nonce, runId } = binding;
  if (artifact.kind !== "ok") {
    return {
      body: renderFixed(artifact.kind, ctx, true),
      summary: renderFixed(artifact.kind, ctx, false),
      quiet: false,
    };
  }
  if (artifact.report.run.range.head !== headSha || artifact.report.run.context !== "action") {
    log.warning(
      "results.json is not for this pull request's head commit; nothing from it is shown",
    );
    return {
      body: renderFixed("invalid", ctx, true),
      summary: renderFixed("invalid", ctx, false),
      quiet: false,
    };
  }
  // P7-15: only the results this run's analyze step wrote, never a file planted beside them.
  const problem = nonceProblem(artifact.report, nonce, runId);
  if (problem !== null) {
    log.warning(`${problem}; nothing from results.json is shown`);
    const kind = nonce === null ? "missing" : "invalid";
    return {
      body: renderFixed(kind, ctx, true),
      summary: renderFixed(kind, ctx, false),
      quiet: false,
    };
  }
  const confined = confine(artifact.report, files);
  const full = { ...ctx, dropped: confined.dropped };
  const quiet = nothingToCheck(confined.report) && ctx.analyze === "success";
  return quiet
    ? {
        body: renderFixed("nothing", full, true),
        summary: renderFixed("nothing", full, false),
        quiet,
      }
    : {
        body: renderReport(confined.report, full, true),
        summary: renderReport(confined.report, full, false),
        quiet,
      };
}

export async function reportMode(io: ActionIo, inputs: Inputs, log: WorkflowLog): Promise<number> {
  requireEvent(io.env, "report", ["pull_request"]);
  const event = readEvent(io.env, io.fs);
  const pr = event.pr;
  const temp = io.env["RUNNER_TEMP"] ?? "";
  if (pr === null || !temp.startsWith("/")) {
    throw new WouldfailError(
      "WF-E401",
      "internal error: no pull request or RUNNER_TEMP in report mode",
    );
  }
  if (inputs.token === null) {
    throw new WouldfailError(
      "WF-E201",
      "mode: report needs the github-token input",
      "pass the workflow token (the `github.token` expression) as `github-token` on the report step (`wouldfail init --github`)",
    );
  }
  const api = new GitHubApi({
    apiUrl: event.apiUrl,
    token: inputs.token,
    fetch: io.fetch,
    sleep: io.sleep,
  });
  const artifact: ArtifactResult = readArtifact(io.fs, `${temp}/${RESULTS_DIR}`);
  if (artifact.kind === "invalid") {
    log.warning(
      `results.json could not be validated (${artifact.problem}); nothing from it is shown`,
    );
  }
  let state: Awaited<ReturnType<typeof prState>>;
  let analyze: JobState;
  try {
    state = await prState(api, event, pr.number);
    analyze = await analyzeConclusion(api, event);
  } catch (error: unknown) {
    log.warning(
      `could not read the pull request from the GitHub API: ${String((error as Error).message)}`,
    );
    return 0;
  }
  const ctx: RenderContext = {
    serverUrl: event.serverUrl,
    owner: event.owner,
    repo: event.repo,
    headSha: pr.headSha,
    analyze,
    stale: state.currentHead !== pr.headSha,
    changedFiles: [...state.files].sort(),
    dropped: 0,
  };
  const { body, summary, quiet } = bodies(
    artifact,
    ctx,
    state.files,
    pr.headSha,
    { nonce: inputs.runNonce, runId: event.runId },
    log,
  );
  writeSummary(io.env, io.fs, summary);
  if (!inputs.comment) {
    log.info("wouldfail: comment: false, so no PR comment");
    return 0;
  }
  await upsert(api, event, pr.number, body, { quiet, stale: ctx.stale, head: pr.headSha }, log);
  return 0;
}

async function upsert(
  api: GitHubApi,
  event: ActionEvent,
  number: number,
  body: string,
  when: { readonly quiet: boolean; readonly stale: boolean; readonly head: string },
  log: WorkflowLog,
): Promise<void> {
  try {
    const sticky = await findSticky(api, event, number);
    // m1: results for an older commit replace only a comment for that same commit, so a late
    // run never overwrites a newer result (whatever order the runs finish in).
    if (when.stale && sticky !== null && sticky.head !== when.head) {
      log.notice(
        "these results are for an older commit; the comment already shows another commit's result",
      );
      return;
    }
    if (sticky === null && when.quiet) {
      log.info("wouldfail: nothing to check in this push, so no comment");
      return;
    }
    const repo = `/repos/${event.owner}/${event.repo}`;
    const response =
      sticky === null
        ? await api.request("POST", `${repo}/issues/${number}/comments`, { body })
        : await api.request("PATCH", `${repo}/issues/comments/${sticky.id}`, { body });
    if (response.status >= 300) {
      log.warning(`the GitHub API answered ${response.status} when writing the comment`);
    }
  } catch (error: unknown) {
    log.warning(`could not write the PR comment: ${String((error as Error).message)}`);
  }
}
