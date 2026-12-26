/**
 * The trusted event data (SEC-07, SEC-50, M-18): the event name, PR number and SHAs, the push
 * `before`/`after`, and the repository, all read from the runner's `GITHUB_EVENT_PATH` payload
 * and `GITHUB_*` variables, which the PR cannot write. The artifact never decides any of them.
 */
import { WouldfailError } from "../core/errors.ts";
import type { FsPort } from "../core/ports.ts";
import type { Env } from "./io.ts";

const SHA = /^[0-9a-f]{40}$/;
export const ZERO_SHA = "0".repeat(40);
const MAX_EVENT_BYTES = 25 * 1024 * 1024;

export interface PullRequestEvent {
  readonly number: number;
  readonly baseSha: string;
  readonly headSha: string;
  /** `owner/repo` of the head branch; null when the head repository was deleted. */
  readonly headRepo: string | null;
  /** The head is in another repository: no comment (FR-64). */
  readonly fork: boolean;
}

export interface PushEvent {
  readonly ref: string;
  readonly before: string;
  readonly after: string;
}

export interface ActionEvent {
  readonly name: string;
  readonly owner: string;
  readonly repo: string;
  readonly defaultBranch: string | null;
  readonly pr: PullRequestEvent | null;
  readonly push: PushEvent | null;
  readonly runId: string;
  readonly runAttempt: string;
  readonly serverUrl: string;
  readonly apiUrl: string;
}

type Json = Readonly<Record<string, unknown>>;

function obj(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function bad(what: string): never {
  throw new WouldfailError(
    "WF-E401",
    `internal error: the GitHub event payload has no valid ${what}`,
    "re-run the job; if it repeats, report it with the event name",
  );
}

function pullRequest(payload: Json, repository: string): PullRequestEvent {
  const pr = obj(payload["pull_request"]) ?? bad("pull_request");
  const number = pr["number"];
  const base = obj(pr["base"]) ?? bad("pull_request.base");
  const head = obj(pr["head"]) ?? bad("pull_request.head");
  const baseSha = str(base["sha"]) ?? "";
  const headSha = str(head["sha"]) ?? "";
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    bad("pull_request.number");
  }
  if (!SHA.test(baseSha) || !SHA.test(headSha)) {
    bad("pull_request SHAs");
  }
  const headRepo = str(obj(head["repo"])?.["full_name"]);
  return { number, baseSha, headSha, headRepo, fork: headRepo !== repository };
}

function push(payload: Json): PushEvent {
  const ref = str(payload["ref"]) ?? bad("ref");
  const before = str(payload["before"]) ?? "";
  const after = str(payload["after"]) ?? "";
  if (!SHA.test(before) || !SHA.test(after)) {
    bad("push before/after");
  }
  return { ref, before, after };
}

/** Reads and checks the event. Missing runner variables are an internal error (not a runner). */
export function readEvent(env: Env, fs: FsPort): ActionEvent {
  const name = env["GITHUB_EVENT_NAME"] ?? "";
  const repository = env["GITHUB_REPOSITORY"] ?? "";
  const path = env["GITHUB_EVENT_PATH"] ?? "";
  const [owner = "", repo = "", ...rest] = repository.split("/");
  if (name === "" || owner === "" || repo === "" || rest.length > 0 || path === "") {
    throw new WouldfailError(
      "WF-E401",
      "internal error: GITHUB_EVENT_NAME, GITHUB_REPOSITORY or GITHUB_EVENT_PATH is not set",
      "run wouldfail-action as a step of a GitHub Actions job",
    );
  }
  const stat = fs.lstat(path);
  const bytes = stat?.kind === "file" && stat.size <= MAX_EVENT_BYTES ? fs.readFile(path) : null;
  let payload: Json | null = null;
  try {
    payload = bytes === null ? null : obj(JSON.parse(bytes.toString("utf8")));
  } catch {
    payload = null;
  }
  if (payload === null) {
    bad("JSON document");
  }
  const defaultBranch = str(obj(payload["repository"])?.["default_branch"]);
  const isPr = name === "pull_request" || name === "pull_request_target";
  return {
    name,
    owner,
    repo,
    defaultBranch,
    pr: isPr ? pullRequest(payload, repository) : null,
    push: name === "push" ? push(payload) : null,
    runId: env["GITHUB_RUN_ID"] ?? "",
    runAttempt: env["GITHUB_RUN_ATTEMPT"] ?? "1",
    serverUrl: (env["GITHUB_SERVER_URL"] ?? "https://github.com").replace(/\/+$/, ""),
    apiUrl: (env["GITHUB_API_URL"] ?? "https://api.github.com").replace(/\/+$/, ""),
  };
}

/**
 * WF-E210 unless the event is one of `allowed` (SEC-05, SEC-52). Checked from `GITHUB_EVENT_NAME`
 * before the payload is read, so a refused event fails closed with nothing else done.
 */
export function requireEvent(env: Env, mode: string, allowed: readonly string[]): void {
  const name = env["GITHUB_EVENT_NAME"] ?? "";
  if (!allowed.includes(name)) {
    throw new WouldfailError(
      "WF-E210",
      `mode: ${mode} refuses the ${JSON.stringify(name.slice(0, 60))} event; it runs only on ${allowed.join(" or ")}`,
      mode === "badge"
        ? "run `mode: badge` in a workflow triggered by `push` to the default branch (`wouldfail init --badge`)"
        : "trigger the workflow with `pull_request` (or `push`), never `pull_request_target`, `issue_comment` or `workflow_run` (`wouldfail init --github`)",
    );
  }
}
