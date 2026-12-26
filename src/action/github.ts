/**
 * GitHub REST client for the report and badge jobs (02 §2.13 HTTP, TC-ACT-028/029).
 *
 * - Node `fetch` against `GITHUB_API_URL` only (GHES works the same way). A pagination `Link`
 *   that points at any other origin is not followed, so the token never leaves the API host.
 * - `per_page=100`, at most 50 pages.
 * - 5xx and network errors are retried twice with backoff (1 s, 2 s); 4xx answers are returned
 *   to the caller, which decides (404 on a branch, 422 on a ref race).
 * No `@actions/*` package (A1: zero runtime dependencies).
 */
import { WouldfailError } from "../core/errors.ts";
import type { FetchLike } from "./io.ts";

export interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
  readonly link: string | null;
}

export interface ApiOptions {
  readonly apiUrl: string;
  readonly token: string;
  readonly fetch: FetchLike;
  readonly sleep: (ms: number) => Promise<void>;
}

const RETRY_DELAYS_MS = [1000, 2000];
const MAX_PAGES = 50;

export class GitHubApi {
  private readonly origin: string;
  private readonly base: string;
  private readonly options: ApiOptions;

  constructor(options: ApiOptions) {
    this.options = options;
    let url: URL;
    try {
      url = new URL(options.apiUrl);
    } catch {
      throw new WouldfailError("WF-E401", "internal error: GITHUB_API_URL is not a URL");
    }
    this.origin = url.origin;
    this.base = options.apiUrl.replace(/\/+$/, "");
  }

  /** One request with the 5xx retry policy. `path` starts with `/`. */
  async request(method: string, path: string, body?: unknown): Promise<ApiResponse> {
    return this.send(method, `${this.base}${path}`, body);
  }

  private async send(method: string, url: string, body?: unknown): Promise<ApiResponse> {
    let lastError = "";
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) {
        await this.options.sleep(RETRY_DELAYS_MS[attempt - 1] ?? 2000);
      }
      try {
        const response = await this.options.fetch(url, {
          method,
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${this.options.token}`,
            "x-github-api-version": "2022-11-28",
            "user-agent": "wouldfail-action",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (response.status >= 500) {
          lastError = `HTTP ${response.status}`;
          continue;
        }
        const text = await response.text();
        let parsed: unknown = null;
        try {
          parsed = text.length === 0 ? null : (JSON.parse(text) as unknown);
        } catch {
          parsed = null;
        }
        return { status: response.status, body: parsed, link: response.headers.get("link") };
      } catch (error: unknown) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    throw new WouldfailError(
      "WF-E401",
      `the GitHub API did not answer ${method} ${new URL(url).pathname} (${lastError}) after ${RETRY_DELAYS_MS.length + 1} attempts`,
      "re-run the job; GitHub's API was unavailable",
    );
  }

  /** Every item of a paginated list. A non-200 answer throws with its status. */
  async list(path: string): Promise<unknown[]> {
    const items: unknown[] = [];
    let url: string | null = `${this.base}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    for (let page = 0; url !== null && page < MAX_PAGES; page++) {
      const response: ApiResponse = await this.send("GET", url);
      if (response.status !== 200 || !Array.isArray(response.body)) {
        throw new WouldfailError(
          "WF-E401",
          `the GitHub API answered ${response.status} to GET ${new URL(url).pathname}`,
          "check the job's `permissions:` block against `wouldfail init --github`",
        );
      }
      items.push(...response.body);
      url = this.nextPage(response.link);
    }
    return items;
  }

  /** The `rel="next"` URL, only when it stays on the API origin. */
  private nextPage(link: string | null): string | null {
    const match = /<([^>]+)>;\s*rel="next"/.exec(link ?? "");
    if (match?.[1] === undefined) {
      return null;
    }
    try {
      const next = new URL(match[1]);
      return next.origin === this.origin ? next.href : null;
    } catch {
      return null;
    }
  }
}
