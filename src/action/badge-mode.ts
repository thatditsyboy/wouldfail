/**
 * `mode: badge` (FR-67, SEC-50..53, M-20, OQ-17, D12).
 *
 * Runs on `push` to the default branch only, in its own job with `contents: write`, no checkout,
 * and no child process (TC-BDG-018). It reads `history.json` from the badge branch, appends the
 * trusted `{github.sha, run time, caught, scored}`, and writes `history.json` plus `badge.json`
 * in one Git Data API commit: blobs, a two-file tree, a commit on the current tip, then a
 * fast-forward ref update (`force: false`). A lost race is retried once from a fresh read, then
 * reported with a notice; a half-written state is impossible (TC-BDG-011).
 */
import { WouldfailError } from "../core/errors.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { RESULTS_DIR, readArtifact } from "./artifact.ts";
import {
  append,
  appendable,
  type Badge,
  badgeBranchProblem,
  badgeFor,
  fileText,
  type History,
  MAX_HISTORY_BYTES,
  NO_BREAKS_BADGE,
  parseHistory,
  validThresholds,
} from "./badge.ts";
import type { WorkflowLog } from "./commands.ts";
import { trustsVerdict } from "./comment.ts";
import { type ActionEvent, readEvent, requireEvent } from "./event.ts";
import { GitHubApi } from "./github.ts";
import type { Inputs } from "./inputs.ts";
import type { ActionIo } from "./io.ts";
import { analyzeConclusion } from "./report-mode.ts";
import { nonceProblem } from "./results-file.ts";

type Json = Readonly<Record<string, unknown>>;
/** The only files a badge branch may hold. */
const BADGE_FILES: ReadonlySet<string> = new Set(["badge.json", "history.json"]);
const asObj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;

interface Tip {
  readonly sha: string | null;
  readonly history: History | null;
  readonly invalid: boolean;
}

async function readTip(api: GitHubApi, repo: string, branch: string): Promise<Tip> {
  const ref = await api.request("GET", `${repo}/git/ref/heads/${branch}`);
  if (ref.status === 404) {
    return { sha: null, history: null, invalid: false };
  }
  const sha = asObj(asObj(ref.body)?.["object"])?.["sha"];
  if (ref.status !== 200 || typeof sha !== "string") {
    throw new WouldfailError(
      "WF-E401",
      `the GitHub API answered ${ref.status} for the badge branch`,
    );
  }
  const commit = await api.request("GET", `${repo}/git/commits/${sha}`);
  const tree = asObj(asObj(commit.body)?.["tree"])?.["sha"];
  if (typeof tree !== "string") {
    return { sha, history: null, invalid: true };
  }
  const listing = await api.request("GET", `${repo}/git/trees/${tree}`);
  const entries = asObj(listing.body)?.["tree"];
  if (listing.status !== 200 || !Array.isArray(entries)) {
    throw new WouldfailError(
      "WF-E401",
      `the GitHub API answered ${listing.status} for the badge branch's tree`,
    );
  }
  // M3: the commit replaces the whole tree, so a branch holding anything else is refused, never
  // overwritten (a mistyped `gh-pages` or `docs` would lose a published site).
  const others = entries
    .map(asObj)
    .filter((e) => !(BADGE_FILES.has(String(e?.["path"])) && e?.["type"] === "blob"))
    .map((e) => String(e?.["path"]));
  if (others.length > 0) {
    throw new WouldfailError(
      "WF-E201",
      `input badge-branch ${JSON.stringify(branch)} holds other files (${others
        .slice(0, 3)
        .map((p) => JSON.stringify(p.slice(0, 100)))
        .join(", ")}${others.length > 3 ? ", ..." : ""}); the badge commit would replace them`,
      "use the default `badge-branch: wouldfail-data`, or a new branch that holds only history.json and badge.json",
    );
  }
  const entry = entries
    .map(asObj)
    .find((e) => e?.["path"] === "history.json" && e["type"] === "blob");
  const blobSha = entry?.["sha"];
  if (typeof blobSha !== "string") {
    return { sha, history: null, invalid: false };
  }
  const blob = await api.request("GET", `${repo}/git/blobs/${blobSha}`);
  const body = asObj(blob.body);
  const size = body?.["size"];
  const content = body?.["content"];
  if (typeof size !== "number" || size > MAX_HISTORY_BYTES || typeof content !== "string") {
    return { sha, history: null, invalid: true };
  }
  const history = parseHistory(Buffer.from(content, "base64"));
  return { sha, history, invalid: history === null };
}

async function createBlob(api: GitHubApi, repo: string, text: string): Promise<string> {
  const response = await api.request("POST", `${repo}/git/blobs`, {
    content: Buffer.from(text, "utf8").toString("base64"),
    encoding: "base64",
  });
  const sha = asObj(response.body)?.["sha"];
  if (response.status !== 201 || typeof sha !== "string") {
    throw new WouldfailError(
      "WF-E401",
      `the GitHub API answered ${response.status} creating a blob`,
    );
  }
  return sha;
}

/** One commit with exactly the two files, then the ref update. True when the ref moved. */
async function commit(
  api: GitHubApi,
  repo: string,
  branch: string,
  tip: string | null,
  files: { readonly history: History; readonly badge: Badge },
  message: string,
): Promise<boolean> {
  const historySha = await createBlob(api, repo, fileText(files.history));
  const badgeSha = await createBlob(api, repo, fileText(files.badge));
  const tree = await api.request("POST", `${repo}/git/trees`, {
    tree: [
      { path: "badge.json", mode: "100644", type: "blob", sha: badgeSha },
      { path: "history.json", mode: "100644", type: "blob", sha: historySha },
    ],
  });
  const treeSha = asObj(tree.body)?.["sha"];
  const made = await api.request("POST", `${repo}/git/commits`, {
    message,
    tree: treeSha,
    parents: tip === null ? [] : [tip],
  });
  const commitSha = asObj(made.body)?.["sha"];
  if (typeof treeSha !== "string" || typeof commitSha !== "string") {
    throw new WouldfailError("WF-E401", "the GitHub API did not create the badge commit");
  }
  const moved =
    tip === null
      ? await api.request("POST", `${repo}/git/refs`, {
          ref: `refs/heads/${branch}`,
          sha: commitSha,
        })
      : await api.request("PATCH", `${repo}/git/refs/heads/${branch}`, {
          sha: commitSha,
          force: false,
        });
  return moved.status === 200 || moved.status === 201;
}

async function checkBranch(api: GitHubApi, event: ActionEvent, branch: string): Promise<void> {
  const problem = badgeBranchProblem(branch, event.defaultBranch);
  if (problem !== null) {
    throw new WouldfailError(
      "WF-E201",
      `input badge-branch ${JSON.stringify(branch.slice(0, 100))} ${problem}`,
      "use the default `badge-branch: wouldfail-data`",
    );
  }
  const info = await api.request("GET", `/repos/${event.owner}/${event.repo}/branches/${branch}`);
  if (info.status === 200 && asObj(info.body)?.["protected"] === true) {
    throw new WouldfailError(
      "WF-E201",
      `input badge-branch ${JSON.stringify(branch)} is a protected branch`,
      "use the default `badge-branch: wouldfail-data`, an unprotected branch that holds only the badge files",
    );
  }
}

interface Prepared {
  readonly api: GitHubApi;
  readonly event: ActionEvent;
  readonly after: string;
  readonly temp: string;
}

async function prepare(io: ActionIo, inputs: Inputs): Promise<Prepared> {
  requireEvent(io.env, "badge", ["push"]);
  const event = readEvent(io.env, io.fs);
  const push = event.push;
  const temp = io.env["RUNNER_TEMP"] ?? "";
  if (push === null || !temp.startsWith("/")) {
    throw new WouldfailError(
      "WF-E401",
      "internal error: no push payload or RUNNER_TEMP in badge mode",
    );
  }
  if (event.defaultBranch === null || push.ref !== `refs/heads/${event.defaultBranch}`) {
    throw new WouldfailError(
      "WF-E210",
      `mode: badge runs only on pushes to the default branch (got ${JSON.stringify(push.ref.slice(0, 100))})`,
      "trigger the badge workflow with `on: push: branches: [<default branch>]` (`wouldfail init --badge`)",
    );
  }
  if (inputs.token === null) {
    throw new WouldfailError(
      "WF-E201",
      "mode: badge needs the github-token input",
      "pass the workflow token (the `github.token` expression) as `github-token` on the badge step (`wouldfail init --badge`)",
    );
  }
  const api = new GitHubApi({
    apiUrl: event.apiUrl,
    token: inputs.token,
    fetch: io.fetch,
    sleep: io.sleep,
  });
  await checkBranch(api, event, inputs.badgeBranch);
  return { api, event, after: push.after, temp };
}

/**
 * Why this push's results may not be used, or null (m2, P7-15, R-PM8): they must be for the
 * pushed commit, from Action context, written by this run's analyze step, and the analyze job's
 * conclusion must vouch for the verdict. Results that fail are invalid: the badge says unknown.
 */
async function trustProblem(
  report: ReportV1,
  prepared: Prepared,
  inputs: Inputs,
): Promise<string | null> {
  if (report.run.range.head !== prepared.after || report.run.context !== "action") {
    return "they are not for the pushed commit";
  }
  const nonce = nonceProblem(report, inputs.runNonce, prepared.event.runId);
  if (nonce !== null) {
    return nonce;
  }
  const analyze = await analyzeConclusion(prepared.api, prepared.event);
  return trustsVerdict(report, analyze)
    ? null
    : `the analyze job ended ${analyze}, which cannot vouch for a ${report.summary.verdict} verdict`;
}

export async function badgeMode(io: ActionIo, inputs: Inputs, log: WorkflowLog): Promise<number> {
  const prepared = await prepare(io, inputs);
  const { api, event, after, temp } = prepared;
  const artifact = readArtifact(io.fs, `${temp}/${RESULTS_DIR}`);
  if (artifact.kind === "missing" || (artifact.kind === "ok" && inputs.runNonce === null)) {
    log.notice(
      artifact.kind === "missing"
        ? "no results for this push (nothing measured, or WF-W203); the badge is unchanged"
        : "the workflow passed no run-nonce from the analyze job, so its results are not used; the badge is unchanged",
    );
    return 0;
  }
  // OQ-17: results that fail validation (out-of-schema thresholds included) are rejected, not
  // clamped: no history entry, a notice, and the badge says `unknown`.
  const problem =
    artifact.kind === "ok" ? await trustProblem(artifact.report, prepared, inputs) : null;
  const report = artifact.kind === "ok" && problem === null ? artifact.report : null;
  const thresholds = report === null ? null : validThresholds(report);
  if (thresholds === null) {
    const why =
      artifact.kind === "invalid" ? artifact.problem : (problem ?? "thresholds out of range");
    log.notice(
      `results.json could not be validated (${why}); no history entry, and the badge shows unknown`,
    );
  } else if (report?.summary.verdict === "unmeasured") {
    log.notice("this push gave nothing to measure; no history entry, and the badge says so");
  } else if (report !== null && !appendable(report)) {
    log.notice(
      "this push scored no mutant or could not be measured; no history entry, badge unchanged",
    );
    return 0;
  }
  const entry = {
    sha: after,
    date: new Date(io.clock.now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
    caught: report?.summary.caught ?? 0,
    scored: report?.summary.scored ?? 0,
  };
  const repo = `/repos/${event.owner}/${event.repo}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const tip = await readTip(api, repo, inputs.badgeBranch);
    if (tip.invalid) {
      log.notice("history.json on the badge branch was not valid; starting a fresh history");
    }
    const base: History = tip.history ?? { schemaVersion: 1, entries: [] };
    const unmeasured = report?.summary.verdict === "unmeasured";
    const history = thresholds === null || unmeasured ? base : append(base, entry);
    const badge = unmeasured ? NO_BREAKS_BADGE : badgeFor(history, thresholds);
    const message = `wouldfail badge for ${after.slice(0, 12)}`;
    if (await commit(api, repo, inputs.badgeBranch, tip.sha, { history, badge }, message)) {
      log.info(
        `wouldfail: badge ${badge.message} (${history.entries.length} push(es) in the window)`,
      );
      return 0;
    }
  }
  log.notice("the badge branch moved twice while updating; this push's entry was not recorded");
  return 0;
}
