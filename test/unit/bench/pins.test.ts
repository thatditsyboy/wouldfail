// R9 (Phase 1 gate): bench/corpus.json, detect.json and h2h.json are pinned, meet their size
// requirements and match the digests the owner signs (bench/PINS.sha256, O8). The full
// reproducibility check is TC-PRF-012 (Phase 9).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url));
const json = (rel: string) =>
  JSON.parse(read(rel).toString("utf8")) as {
    status: string;
    pinnedAt: string;
    entries: Array<Record<string, unknown>>;
    fixtures?: Array<{ path: string }>;
  };
const SHA = /^[0-9a-f]{40}$/;

describe("R9 benchmark corpora", () => {
  it.each(["bench/corpus.json", "bench/detect.json", "bench/h2h.json"])(
    "%s is pinned before Dec 11",
    (rel) => {
      const doc = json(rel);
      expect(doc.status).toBe("pinned");
      expect(Date.parse(doc.pinnedAt)).toBeLessThan(Date.parse("2026-12-11T23:59:59Z"));
    },
  );

  it("corpus.json: >= 20 merged PRs from >= 3 repos, all runners, <= 400 source lines, pinned SHAs", () => {
    const { entries } = json("bench/corpus.json");
    expect(entries.length).toBeGreaterThanOrEqual(20);
    expect(new Set(entries.map((e) => e["repo"])).size).toBeGreaterThanOrEqual(3);
    expect(new Set(entries.map((e) => e["runner"]))).toEqual(new Set(["vitest", "jest", "pytest"]));
    for (const e of entries) {
      expect(e["baseSha"]).toMatch(SHA);
      expect(e["headSha"]).toMatch(SHA);
      expect(Number(e["sourceLinesChanged"])).toBeLessThanOrEqual(400);
      expect(typeof e["install"]).toBe("string");
    }
  });

  it("detect.json: >= 40 repos pinned at a commit, with >= 5 workspace monorepos", () => {
    const { entries } = json("bench/detect.json");
    expect(entries.length).toBeGreaterThanOrEqual(40);
    expect(entries.every((e) => SHA.test(String(e["sha"])))).toBe(true);
    const expected = entries.map((e) => e["expected"] as Record<string, unknown>);
    expect(expected.filter((x) => x["workspaces"] === true).length).toBeGreaterThanOrEqual(5);
    expect(expected.filter((x) => x["layout"] === "src").length).toBeGreaterThanOrEqual(3);
    expect(expected.filter((x) => x["layout"] === "flat").length).toBeGreaterThanOrEqual(3);
  });

  it("h2h.json: >= 10 PRs per competitor, defu#111 included, 05b fixtures present", () => {
    const doc = json("bench/h2h.json");
    for (const competitor of ["killdiff", "tautest"]) {
      expect(
        doc.entries.filter((e) => (e["competitors"] as string[]).includes(competitor)).length,
      ).toBeGreaterThanOrEqual(10);
    }
    expect(doc.entries.some((e) => e["repo"] === "unjs/defu" && e["pr"] === 111)).toBe(true);
    for (const fixture of doc.fixtures ?? []) {
      expect(existsSync(new URL(`../../../${fixture.path}`, import.meta.url))).toBe(true);
    }
  });

  it("bench/PINS.sha256 matches the committed files", () => {
    for (const line of read("bench/PINS.sha256").toString("utf8").trim().split("\n")) {
      const [digest, rel] = line.split(/\s+/);
      expect(
        createHash("sha256")
          .update(read(rel ?? ""))
          .digest("hex"),
      ).toBe(digest);
    }
  });
});
