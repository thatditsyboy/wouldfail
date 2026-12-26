/**
 * Fake GitHub REST API for Action tests (06 §1.2 level A): an in-memory HTTP server on 127.0.0.1
 * with the endpoints the Action's report and badge modes use. Issue comments (sticky upsert,
 * paginated with a `Link` header), PR labels, the pull request and its file list, the jobs of a
 * workflow run attempt (R-PM8), branch protection info, and the Git Data API (badge commit on
 * `wouldfail-data` and the reads badge history needs). Every request is recorded.
 *
 * Tokens map to GitHub-shaped scopes: read and write per resource, write implies read, reads need
 * only read, and a PR comment takes `issues:write` or `pull-requests:write`. Tests can then prove
 * a mode never needs more than its job's `permissions:` grant, without pushing it to over-request.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Resource = "contents" | "pull-requests" | "issues" | "metadata" | "actions";
export type Permission = `${Resource}:${"read" | "write"}`;

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly token: string | undefined;
  readonly body: unknown;
}

export interface Comment {
  id: number;
  body: string;
  user: { login: string; type: "Bot" | "User" };
}

export interface PullRequest {
  head: { sha: string };
  files: string[];
}

export interface Job {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "skipped" | null;
}

export interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: "blob" | "tree";
  readonly sha: string;
}

interface BlobObject {
  readonly sha: string;
  readonly kind: "blob";
  readonly bytes: Buffer;
}
interface TreeObject {
  readonly sha: string;
  readonly kind: "tree";
  readonly entries: readonly TreeEntry[];
}
interface CommitObject {
  readonly sha: string;
  readonly kind: "commit";
  readonly message: string;
  readonly tree: string;
  readonly parents: readonly string[];
}
export type GitObject = BlobObject | TreeObject | CommitObject;
type Unstored<T> = T extends unknown ? Omit<T, "sha"> : never;
type CommitBody = { message: string; tree: string; parents?: string[] };

/** A primary (403) or secondary (429) rate limit that starts after `after` served requests. */
export interface RateLimit {
  readonly status: 403 | 429;
  readonly after?: number;
  readonly retryAfterSeconds?: number;
}

export interface FakeGitHubOptions {
  readonly owner?: string;
  readonly repo?: string;
  /** token → granted permissions. Requests without a known token get 401. */
  readonly tokens?: Readonly<Record<string, readonly Permission[]>>;
  readonly botLogin?: string;
}

/** Tokens shaped like the `permissions:` blocks of the jobs that use them. */
export const DEFAULT_TOKENS: Readonly<Record<string, readonly Permission[]>> = Object.freeze({
  "read-token": ["contents:read", "pull-requests:read", "issues:read", "metadata:read"],
  "pr-token": ["pull-requests:write", "metadata:read"],
  "issues-token": ["issues:write", "metadata:read"],
  /** Template C's badge job: `actions: read` + `contents: write`. */
  "badge-token": ["actions:read", "contents:write", "metadata:read"],
  /** Template A's report job: `actions: read` + `pull-requests: write`. */
  "report-token": ["actions:read", "pull-requests:write", "metadata:read"],
});

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

interface Ctx {
  readonly params: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly url: URL;
}

type Handler = (ctx: Ctx) => Reply;

interface Route {
  readonly method: string;
  readonly pattern: RegExp;
  readonly keys: readonly string[];
  /** Any one of these grants access; empty means no scope is needed. */
  readonly needs: readonly Permission[];
  readonly handler: Handler;
}

const RATE_LIMIT_MESSAGES = {
  403: "API rate limit exceeded for installation.",
  429: "You have exceeded a secondary rate limit.",
} as const;
const JSON_TYPE = "application/json; charset=utf-8";
const NOT_FOUND: Reply = { status: 404, body: { message: "Not Found" } };

export class FakeGitHubApi {
  readonly owner: string;
  readonly repo: string;
  readonly requests: RecordedRequest[] = [];
  readonly comments = new Map<number, Comment[]>();
  readonly labels = new Map<number, string[]>();
  readonly refs = new Map<string, string>();
  readonly pulls = new Map<number, PullRequest>();
  /** `<run id>/<attempt>` → jobs of that run attempt. */
  readonly jobs = new Map<string, Job[]>();
  readonly protectedBranches = new Set<string>();
  readonly objects = new Map<string, GitObject>();
  /** Set to make every later request fail the way GitHub's rate limiter does. */
  rateLimit: RateLimit | undefined;
  private readonly tokens: Readonly<Record<string, readonly Permission[]>>;
  private readonly botLogin: string;
  private readonly routes: Route[] = [];
  private server: Server | undefined;
  private nextId = 1;
  private served = 0;

  constructor(options: FakeGitHubOptions = {}) {
    this.owner = options.owner ?? "acme";
    this.repo = options.repo ?? "widgets";
    this.tokens = options.tokens ?? DEFAULT_TOKENS;
    this.botLogin = options.botLogin ?? "github-actions[bot]";
    this.registerIssueRoutes(`/repos/${this.owner}/${this.repo}`);
    this.registerPullRoutes(`/repos/${this.owner}/${this.repo}`);
    this.registerGitWriteRoutes(`/repos/${this.owner}/${this.repo}`);
    this.registerGitReadRoutes(`/repos/${this.owner}/${this.repo}`);
  }

  /** Starts listening on an ephemeral port and returns the base URL (like GITHUB_API_URL). */
  async start(): Promise<string> {
    const server = createServer((req, res) => {
      // m14: a failed body read or a throwing handler answers 500 instead of rejecting unhandled.
      void this.dispatch(req, res).catch((error: unknown) =>
        res.headersSent || res.destroyed
          ? res.destroy()
          : send(res, { status: 500, body: { message: `fake API error: ${String(error)}` } }),
      );
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    }
  }

  private route(method: string, template: string, needs: Permission[], handler: Handler): void {
    const keys: string[] = [];
    const source = template.replace(/:(\w+)(\*)?/g, (_, key: string, rest?: string) => {
      keys.push(key);
      return rest === undefined ? "([^/]+)" : "(.+)";
    });
    this.routes.push({ method, pattern: new RegExp(`^${source}$`), keys, needs, handler });
  }

  private registerIssueRoutes(repo: string): void {
    const read: Permission[] = ["issues:read", "pull-requests:read"];
    const write: Permission[] = ["issues:write", "pull-requests:write"];
    this.route("GET", `${repo}/issues/:n/comments`, read, ({ params, url }) =>
      paginate(this.comments.get(Number(params["n"])) ?? [], url),
    );
    this.route("POST", `${repo}/issues/:n/comments`, write, ({ params, body }) => {
      const type = this.botLogin.endsWith("[bot]") ? "Bot" : "User";
      const comment: Comment = {
        id: this.nextId++,
        body: bodyText(body),
        user: { login: this.botLogin, type },
      };
      const n = Number(params["n"]);
      this.comments.set(n, [...(this.comments.get(n) ?? []), comment]);
      return { status: 201, body: comment };
    });
    this.route("PATCH", `${repo}/issues/comments/:id`, write, ({ params, body }) => {
      const found = [...this.comments.values()].flat().find((c) => c.id === Number(params["id"]));
      if (found !== undefined) {
        found.body = bodyText(body);
      }
      return found === undefined ? NOT_FOUND : { status: 200, body: found };
    });
    this.route("GET", `${repo}/issues/:n/labels`, read, ({ params }) => ({
      status: 200,
      body: (this.labels.get(Number(params["n"])) ?? []).map((name) => ({ name })),
    }));
  }

  private registerPullRoutes(repo: string): void {
    const read: Permission[] = ["pull-requests:read"];
    this.route("GET", `${repo}/pulls/:n`, read, ({ params }) => {
      const pr = this.pulls.get(Number(params["n"]));
      return pr === undefined
        ? NOT_FOUND
        : { status: 200, body: { number: Number(params["n"]), head: pr.head } };
    });
    this.route("GET", `${repo}/pulls/:n/files`, read, ({ params, url }) =>
      paginate(
        (this.pulls.get(Number(params["n"]))?.files ?? []).map((filename) => ({ filename })),
        url,
      ),
    );
    this.route(
      "GET",
      `${repo}/actions/runs/:id/attempts/:attempt/jobs`,
      ["actions:read"],
      ({ params }) => {
        const jobs = this.jobs.get(`${params["id"]}/${params["attempt"]}`);
        return jobs === undefined
          ? NOT_FOUND
          : { status: 200, body: { total_count: jobs.length, jobs } };
      },
    );
    this.route("GET", `${repo}/branches/:branch*`, ["contents:read"], ({ params }) => {
      const name = params["branch"] ?? "";
      return this.refs.has(name)
        ? { status: 200, body: { name, protected: this.protectedBranches.has(name) } }
        : NOT_FOUND;
    });
  }

  private registerGitWriteRoutes(repo: string): void {
    this.route("POST", `${repo}/git/blobs`, ["contents:write"], ({ body }) => {
      const { content, encoding } = body as { content: string; encoding?: string };
      const bytes = Buffer.from(content, encoding === "base64" ? "base64" : "utf8");
      return { status: 201, body: { sha: this.store({ kind: "blob", bytes }) } };
    });
    this.route("POST", `${repo}/git/trees`, ["contents:write"], ({ body }) => {
      const { tree, base_tree } = body as { tree: TreeEntry[]; base_tree?: string };
      const base = base_tree === undefined ? [] : this.treeEntries(base_tree);
      const paths = new Set(tree.map((e) => e.path));
      const entries = [...base.filter((e) => !paths.has(e.path)), ...tree];
      return { status: 201, body: { sha: this.store({ kind: "tree", entries }) } };
    });
    this.route("POST", `${repo}/git/commits`, ["contents:write"], ({ body }) => {
      const { parents = [], ...rest } = body as CommitBody;
      return { status: 201, body: { sha: this.store({ kind: "commit", ...rest, parents }) } };
    });
    this.route("POST", `${repo}/git/refs`, ["contents:write"], ({ body }) => {
      const { ref, sha } = body as { ref: string; sha: string };
      this.refs.set(ref.replace(/^refs\/heads\//, ""), sha);
      return { status: 201, body: { ref, object: { sha } } };
    });
    this.route("PATCH", `${repo}/git/refs/heads/:branch*`, ["contents:write"], (ctx) =>
      this.moveRef(ctx.params["branch"] ?? "", ctx.body as { sha: string; force?: boolean }),
    );
  }

  private moveRef(branch: string, { sha, force }: { sha: string; force?: boolean }): Reply {
    const tip = this.refs.get(branch);
    if (tip === undefined) {
      return { status: 422, body: { message: "Reference does not exist" } };
    }
    if (this.objects.get(sha)?.kind !== "commit") {
      return { status: 422, body: { message: "Object does not exist" } };
    }
    if (force !== true && !this.descendsFrom(sha, tip)) {
      return { status: 422, body: { message: "Update is not a fast forward" } };
    }
    this.refs.set(branch, sha);
    return refBody(branch, sha);
  }

  /** True when `ancestor` is `sha` or reachable from it through stored parents. */
  private descendsFrom(sha: string, ancestor: string): boolean {
    const queue = [sha];
    const seen = new Set<string>();
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (next === ancestor) {
        return true;
      }
      const object = this.objects.get(next);
      if (!seen.has(next) && object?.kind === "commit") {
        seen.add(next);
        queue.push(...object.parents);
      }
    }
    return false;
  }

  private registerGitReadRoutes(repo: string): void {
    this.route("GET", `${repo}/git/ref/heads/:branch*`, ["contents:read"], ({ params }) => {
      const sha = this.refs.get(params["branch"] ?? "");
      return sha === undefined ? NOT_FOUND : refBody(params["branch"] ?? "", sha);
    });
    const show =
      <T extends GitObject>(kind: T["kind"], view: (object: T) => unknown): Handler =>
      ({ params }) => {
        const object = this.objects.get(params["sha"] ?? "");
        return object?.kind === kind ? { status: 200, body: view(object as T) } : NOT_FOUND;
      };
    const commitView = (c: CommitObject) => ({
      sha: c.sha,
      message: c.message,
      tree: { sha: c.tree },
      parents: c.parents.map((sha) => ({ sha })),
    });
    const treeView = (t: TreeObject) => ({ sha: t.sha, tree: t.entries, truncated: false });
    this.route("GET", `${repo}/git/commits/:sha`, ["contents:read"], show("commit", commitView));
    this.route("GET", `${repo}/git/trees/:sha`, ["contents:read"], show("tree", treeView));
    this.route("GET", `${repo}/git/blobs/:sha`, ["contents:read"], show("blob", blobBody));
  }

  private treeEntries(sha: string): readonly TreeEntry[] {
    const object = this.objects.get(sha);
    return object?.kind === "tree" ? object.entries : [];
  }

  private store(object: Unstored<GitObject>): string {
    const sha = (this.nextId++).toString(16).padStart(40, "0");
    this.objects.set(sha, { ...object, sha } as GitObject);
    return sha;
  }

  private rateLimited(): Reply | undefined {
    const limit = this.rateLimit;
    if (limit === undefined || this.served <= (limit.after ?? 0)) {
      return undefined;
    }
    const reset = String(Math.floor(Date.now() / 1000) + 60);
    const retry = limit.retryAfterSeconds;
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset };
    return {
      status: limit.status,
      body: { message: RATE_LIMIT_MESSAGES[limit.status] },
      headers: retry === undefined ? headers : { ...headers, "retry-after": String(retry) },
    };
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    // Like GitHub, pagination links are absolute URLs on the API's own origin.
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "fake"}`);
    const token = /^(?:Bearer|token) (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const body = await readBody(req);
    this.requests.push({ method, path: url.pathname, token, body });
    const perms = token === undefined ? undefined : this.tokens[token];
    if (perms === undefined) {
      return send(res, { status: 401, body: { message: "Bad credentials" } });
    }
    this.served++;
    const limited = this.rateLimited();
    if (limited !== undefined) {
      return send(res, limited);
    }
    for (const route of this.routes) {
      const match = route.method === method ? route.pattern.exec(url.pathname) : null;
      if (match === null) {
        continue;
      }
      if (route.needs.length > 0 && !route.needs.some((p) => grants(perms, p))) {
        return send(res, {
          status: 403,
          body: { message: "Resource not accessible by integration" },
        });
      }
      const params = Object.fromEntries(
        route.keys.map((k, i) => [k, decodeURIComponent(match[i + 1] ?? "")]),
      );
      return send(res, route.handler({ params, body, url }));
    }
    return send(res, NOT_FOUND);
  }
}

/** A held write scope implies the read scope of the same resource, as on GitHub. */
export function grants(perms: readonly Permission[], needed: Permission): boolean {
  if (perms.includes(needed)) {
    return true;
  }
  const [resource, level] = needed.split(":") as [Resource, "read" | "write"];
  return level === "read" && perms.includes(`${resource}:write`);
}

/** GitHub-style page of a list: `per_page` (default 30, max 100), `page`, and a `Link` header. */
function paginate(items: readonly unknown[], url: URL): Reply {
  const query = url.searchParams;
  const perPage = Math.min(Math.max(Number(query.get("per_page") ?? 30) || 30, 1), 100);
  const last = Math.max(Math.ceil(items.length / perPage), 1);
  const page = Math.max(Number(query.get("page") ?? 1) || 1, 1);
  const link = (n: number, rel: string): string => {
    const target = new URL(url.href);
    target.searchParams.set("per_page", String(perPage));
    target.searchParams.set("page", String(n));
    return `<${target.href}>; rel="${rel}"`;
  };
  const links = [];
  if (page < last) {
    links.push(link(page + 1, "next"), link(last, "last"));
  }
  if (page > 1) {
    links.push(link(1, "first"), link(Math.min(page - 1, last), "prev"));
  }
  const slice = items.slice((page - 1) * perPage, page * perPage);
  return links.length === 0
    ? { status: 200, body: slice }
    : { status: 200, body: slice, headers: { link: links.join(", ") } };
}

function refBody(branch: string, sha: string): Reply {
  return { status: 200, body: { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } } };
}

function blobBody(blob: BlobObject) {
  return {
    sha: blob.sha,
    size: blob.bytes.length,
    encoding: "base64",
    content: blob.bytes.toString("base64"),
  };
}

function bodyText(body: unknown): string {
  const value = (body as { body?: unknown } | null | undefined)?.body;
  return typeof value === "string" ? value : "";
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text.length === 0 ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return text;
  }
}

function send(res: ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { "content-type": JSON_TYPE, ...reply.headers });
  res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
}
