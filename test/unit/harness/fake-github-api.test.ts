import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeGitHubApi, grants } from "../../harness/fake-github-api.ts";

let api: FakeGitHubApi;
let base = "";

beforeEach(async () => {
  api = new FakeGitHubApi();
  base = await api.start();
});

afterEach(async () => {
  await api.stop();
});

async function call(method: string, path: string, token: string | undefined, body?: unknown) {
  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  if (token !== undefined) {
    headers["authorization"] = `Bearer ${token}`;
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text.length > 0 ? (JSON.parse(text) as unknown) : undefined,
  };
}

const repo = "/repos/acme/widgets";

describe("FakeGitHubApi: sticky comment", () => {
  it("creates, lists and updates a PR comment with a pull-requests token", async () => {
    const created = await call("POST", `${repo}/issues/7/comments`, "pr-token", {
      body: "<!-- wouldfail:sticky --> v1",
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: number }).id;
    const updated = await call("PATCH", `${repo}/issues/comments/${id}`, "pr-token", {
      body: "<!-- wouldfail:sticky --> v2",
    });
    expect(updated.status).toBe(200);
    const listed = await call("GET", `${repo}/issues/7/comments`, "pr-token");
    expect(listed.body).toEqual([
      {
        id,
        body: "<!-- wouldfail:sticky --> v2",
        user: { login: "github-actions[bot]", type: "Bot" },
      },
    ]);
    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `POST ${repo}/issues/7/comments`,
      `PATCH ${repo}/issues/comments/${id}`,
      `GET ${repo}/issues/7/comments`,
    ]);
  });

  it("refuses writes from a read-only token (least privilege) and unknown tokens", async () => {
    expect(
      (await call("POST", `${repo}/issues/7/comments`, "read-token", { body: "x" })).status,
    ).toBe(403);
    expect((await call("GET", `${repo}/issues/7/comments`, undefined)).status).toBe(401);
    expect((await call("GET", `${repo}/issues/7/comments`, "stolen")).status).toBe(401);
    expect(api.comments.size).toBe(0);
  });

  it("serves PR labels for the override label", async () => {
    api.labels.set(7, ["wouldfail:override"]);
    expect((await call("GET", `${repo}/issues/7/labels`, "pr-token")).body).toEqual([
      { name: "wouldfail:override" },
    ]);
  });

  it("returns 404 for unknown routes", async () => {
    expect((await call("GET", "/repos/acme/other/issues/1/comments", "pr-token")).status).toBe(404);
  });
});

describe("FakeGitHubApi: badge via the Git Data API", () => {
  it("updates wouldfail-data in one commit with a contents:write token", async () => {
    const tip = await commitOnData();
    const ref = await call("GET", `${repo}/git/ref/heads/wouldfail-data`, "badge-token");
    expect(ref.status).toBe(200);
    const blob = (
      await call("POST", `${repo}/git/blobs`, "badge-token", { content: "{}", encoding: "utf-8" })
    ).body as { sha: string };
    const tree = (
      await call("POST", `${repo}/git/trees`, "badge-token", {
        tree: [{ path: "badge.json", sha: blob.sha }],
      })
    ).body as { sha: string };
    const commit = (
      await call("POST", `${repo}/git/commits`, "badge-token", {
        message: "badge",
        tree: tree.sha,
        parents: [tip],
      })
    ).body as { sha: string };
    const moved = await call("PATCH", `${repo}/git/refs/heads/wouldfail-data`, "badge-token", {
      sha: commit.sha,
    });
    expect(moved.status).toBe(200);
    expect(api.refs.get("wouldfail-data")).toBe(commit.sha);
    expect(api.objects.get(commit.sha)?.kind).toBe("commit");
  });

  it("refuses badge writes without contents:write", async () => {
    expect((await call("POST", `${repo}/git/blobs`, "read-token", { content: "{}" })).status).toBe(
      403,
    );
    expect((await call("POST", `${repo}/git/blobs`, "pr-token", { content: "{}" })).status).toBe(
      403,
    );
  });

  it("refuses to move a branch that does not exist", async () => {
    expect(
      (await call("PATCH", `${repo}/git/refs/heads/nope`, "badge-token", { sha: "a".repeat(40) }))
        .status,
    ).toBe(422);
  });
});

/** Seeds wouldfail-data with one root commit through the API and returns its SHA. */
async function commitOnData(parents: string[] = []): Promise<string> {
  const tree = (await call("POST", `${repo}/git/trees`, "badge-token", { tree: [] })).body as {
    sha: string;
  };
  const commit = (
    await call("POST", `${repo}/git/commits`, "badge-token", {
      message: "seed",
      tree: tree.sha,
      parents,
    })
  ).body as { sha: string };
  if (!api.refs.has("wouldfail-data")) {
    api.refs.set("wouldfail-data", commit.sha);
  }
  return commit.sha;
}

describe("FakeGitHubApi: read and write scopes (M5)", () => {
  it("write implies read for the same resource only", () => {
    expect(grants(["contents:write"], "contents:read")).toBe(true);
    expect(grants(["issues:read"], "issues:write")).toBe(false);
    expect(grants(["pull-requests:write"], "issues:read")).toBe(false);
  });

  it("lets a read-only token list comments and labels", async () => {
    api.comments.set(7, [{ id: 1, body: "hi", user: { login: "x", type: "User" as const } }]);
    api.labels.set(7, ["wouldfail:override"]);
    const tokens = { only: ["pull-requests:read" as const], issues: ["issues:read" as const] };
    const scoped = new FakeGitHubApi({ tokens });
    scoped.comments.set(7, [{ id: 1, body: "hi", user: { login: "x", type: "User" as const } }]);
    const scopedBase = await scoped.start();
    try {
      for (const token of ["only", "issues"]) {
        const headers = { authorization: `Bearer ${token}` };
        expect((await fetch(`${scopedBase}${repo}/issues/7/comments`, { headers })).status).toBe(
          200,
        );
        expect((await fetch(`${scopedBase}${repo}/issues/7/labels`, { headers })).status).toBe(200);
      }
    } finally {
      await scoped.stop();
    }
    expect((await call("GET", `${repo}/issues/7/comments`, "read-token")).status).toBe(200);
    expect((await call("GET", `${repo}/issues/7/labels`, "read-token")).body).toEqual([
      { name: "wouldfail:override" },
    ]);
  });

  it("lets an issues:write-only token post and edit a PR comment", async () => {
    const created = await call("POST", `${repo}/issues/7/comments`, "issues-token", { body: "a" });
    expect(created.status).toBe(201);
    const id = (created.body as { id: number }).id;
    const edited = await call("PATCH", `${repo}/issues/comments/${id}`, "issues-token", {
      body: "b",
    });
    expect(edited.status).toBe(200);
    expect(api.comments.get(7)?.[0]?.body).toBe("b");
  });

  it("refuses a token with neither issues nor pull-requests scopes", async () => {
    expect((await call("GET", `${repo}/issues/7/comments`, "badge-token")).status).toBe(403);
    expect((await call("GET", `${repo}/issues/7/labels`, "badge-token")).status).toBe(403);
    expect(
      (await call("POST", `${repo}/issues/7/comments`, "badge-token", { body: "x" })).status,
    ).toBe(403);
    expect(api.comments.size).toBe(0);
  });

  it("needs contents:read for git reads", async () => {
    api.refs.set("wouldfail-data", "0".repeat(40));
    expect((await call("GET", `${repo}/git/ref/heads/wouldfail-data`, "pr-token")).status).toBe(
      403,
    );
    expect((await call("GET", `${repo}/git/ref/heads/wouldfail-data`, "read-token")).status).toBe(
      200,
    );
  });
});

describe("FakeGitHubApi: Phase 7 endpoints", () => {
  it("paginates comments with a GitHub-style Link header", async () => {
    api.comments.set(
      7,
      [1, 2, 3, 4, 5].map((id) => ({
        id,
        body: `c${id}`,
        user: { login: "x", type: "User" as const },
      })),
    );
    const first = await call("GET", `${repo}/issues/7/comments?per_page=2`, "read-token");
    expect((first.body as { id: number }[]).map((c) => c.id)).toEqual([1, 2]);
    const link = first.headers.get("link") ?? "";
    expect(link).toContain(`${repo}/issues/7/comments?per_page=2&page=2>; rel="next"`);
    expect(link).toContain('page=3>; rel="last"');
    const last = await call("GET", `${repo}/issues/7/comments?per_page=2&page=3`, "read-token");
    expect((last.body as { id: number }[]).map((c) => c.id)).toEqual([5]);
    expect(last.headers.get("link")).not.toContain('rel="next"');
    expect(last.headers.get("link")).toContain('rel="prev"');
    const all = await call("GET", `${repo}/issues/7/comments`, "read-token");
    expect(all.headers.get("link")).toBeNull();
    expect(all.body).toHaveLength(5);
  });

  it("rejects a non-fast-forward ref update unless forced", async () => {
    const tip = await commitOnData();
    const child = await commitOnData([tip]);
    const unrelated = await commitOnData();
    const path = `${repo}/git/refs/heads/wouldfail-data`;
    const refused = await call("PATCH", path, "badge-token", { sha: unrelated });
    expect(refused).toMatchObject({
      status: 422,
      body: { message: "Update is not a fast forward" },
    });
    expect(api.refs.get("wouldfail-data")).toBe(tip);
    expect((await call("PATCH", path, "badge-token", { sha: child })).status).toBe(200);
    expect((await call("PATCH", path, "badge-token", { sha: unrelated, force: true })).status).toBe(
      200,
    );
    expect(api.refs.get("wouldfail-data")).toBe(unrelated);
    expect((await call("PATCH", path, "badge-token", { sha: "f".repeat(40) })).status).toBe(422);
  });

  it.each([403, 429] as const)("answers %i once the rate limit is reached", async (status) => {
    api.rateLimit = { status, after: 1, retryAfterSeconds: 30 };
    expect((await call("GET", `${repo}/issues/7/labels`, "read-token")).status).toBe(200);
    const limited = await call("GET", `${repo}/issues/7/labels`, "read-token");
    expect(limited.status).toBe(status);
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(limited.headers.get("retry-after")).toBe("30");
    expect((limited.body as { message: string }).message).toMatch(/rate limit/);
  });

  it("serves commits, trees and blobs for badge history reads", async () => {
    const blob = (
      await call("POST", `${repo}/git/blobs`, "badge-token", { content: '{"score":1}' })
    ).body as { sha: string };
    const entry = { path: "badge.json", mode: "100644", type: "blob", sha: blob.sha };
    const tree = (await call("POST", `${repo}/git/trees`, "badge-token", { tree: [entry] }))
      .body as { sha: string };
    const commit = (
      await call("POST", `${repo}/git/commits`, "badge-token", { message: "m", tree: tree.sha })
    ).body as { sha: string };
    const readCommit = await call("GET", `${repo}/git/commits/${commit.sha}`, "read-token");
    expect(readCommit.body).toEqual({
      sha: commit.sha,
      message: "m",
      tree: { sha: tree.sha },
      parents: [],
    });
    const readTree = await call("GET", `${repo}/git/trees/${tree.sha}`, "read-token");
    expect(readTree.body).toMatchObject({ sha: tree.sha, tree: [entry] });
    const readBlob = await call("GET", `${repo}/git/blobs/${blob.sha}`, "read-token");
    const content = (readBlob.body as { content: string }).content;
    expect(Buffer.from(content, "base64").toString("utf8")).toBe('{"score":1}');
    expect((await call("GET", `${repo}/git/blobs/${tree.sha}`, "read-token")).status).toBe(404);
  });
});

describe("FakeGitHubApi: failures inside the fake (m14)", () => {
  it("answers 500 when a handler throws, and keeps serving", async () => {
    const res = await fetch(`${base}${repo}/git/refs`, {
      method: "POST",
      headers: { authorization: "Bearer badge-token" },
      body: "not json",
    });
    expect(res.status).toBe(500);
    expect((await call("GET", `${repo}/issues/7/labels`, "read-token")).status).toBe(200);
  });

  it("survives a request whose body read fails", async () => {
    const url = new URL(`${base}${repo}/issues/7/comments`);
    await new Promise<void>((resolve) => {
      const req = request(url, {
        method: "POST",
        headers: { authorization: "Bearer pr-token", "content-length": "100" },
      });
      req.on("error", () => resolve());
      req.write("{", () => {
        req.destroy();
        setTimeout(resolve, 50);
      });
    });
    expect((await call("GET", `${repo}/issues/7/labels`, "read-token")).status).toBe(200);
    expect(api.comments.size).toBe(0);
  });
});
