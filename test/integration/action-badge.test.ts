/**
 * `mode: badge` against the fake Git Data API: TC-BDG-001 (fake), 004 (OQ-17), 007, 008, 009,
 * 011, 013, 015, 018, TC-SEC-081, TC-SEC-083.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../../src/action/io.ts";
import type { ProcPort } from "../../src/core/ports.ts";
import {
  makeReport,
  prPayload,
  pushPayload,
  runStep,
  type StepEnv,
  stepEnv,
} from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";

const BEFORE = "1".repeat(40);
const AFTER = "2".repeat(40);
let api: FakeGitHubApi;
let url = "";
const steps: StepEnv[] = [];

beforeEach(async () => {
  api = new FakeGitHubApi({ owner: "acme", repo: "widgets" });
  url = await api.start();
  api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "success" }]);
});

afterEach(async () => {
  await api.stop();
  for (const step of steps.splice(0)) {
    step.cleanup();
  }
});

function step(
  options: { event?: string; payload?: unknown; inputs?: Record<string, string> } = {},
) {
  const s = stepEnv({
    event: options.event ?? "push",
    payload: options.payload ?? pushPayload(BEFORE, AFTER),
    inputs: { mode: "badge", "github-token": "badge-token", ...options.inputs },
    apiUrl: url,
  });
  steps.push(s);
  return s;
}

/** The two files on the badge branch, parsed. */
function branchFiles(branch = "wouldfail-data"): Record<string, unknown> {
  const tip = api.refs.get(branch);
  const commit = tip === undefined ? undefined : api.objects.get(tip);
  const tree = commit?.kind === "commit" ? api.objects.get(commit.tree) : undefined;
  const out: Record<string, unknown> = {};
  for (const entry of tree?.kind === "tree" ? tree.entries : []) {
    const blob = api.objects.get(entry.sha);
    if (blob?.kind === "blob") {
      out[entry.path] = JSON.parse(blob.bytes.toString("utf8"));
    }
  }
  return out;
}

/** Results for the push to `head` (AFTER unless given), as that run's analyze step wrote them. */
const scored = (caught: number, total: number, head = AFTER) =>
  makeReport({
    head,
    mutants: Array.from({ length: total }, (_, i) => ({
      status: i < caught ? ("killed" as const) : ("survived" as const),
      line: i + 1,
    })),
  });

const neverSpawn: ProcPort = {
  run() {
    throw new Error("the badge job must not start a process");
  },
};

describe("badge mode", () => {
  it("TC-BDG-001 / TC-BDG-015 / TC-BDG-018 records the trusted push SHA in one commit, no process", async () => {
    const s = step();
    s.writeResults(scored(18, 20));
    expect((await runStep(s, undefined, { proc: neverSpawn })).code).toBe(0);
    const files = branchFiles();
    expect(files["history.json"]).toEqual({
      schemaVersion: 1,
      entries: [{ sha: AFTER, date: "2026-12-11T10:00:00Z", caught: 18, scored: 20 }],
    });
    expect(files["badge.json"]).toEqual({
      schemaVersion: 1,
      label: "test strength",
      message: "90%",
      color: "brightgreen",
    });
    const commits = [...api.objects.values()].filter((o) => o.kind === "commit");
    expect(commits).toHaveLength(1);
    expect(commits[0]?.kind === "commit" ? commits[0].parents : null).toEqual([]);
  });

  it("appends to the existing history with a fast-forward commit", async () => {
    for (const after of [AFTER, "3".repeat(40)]) {
      const s = step({ payload: pushPayload(BEFORE, after) });
      s.writeResults(scored(10, 10, after));
      await runStep(s);
    }
    const history = branchFiles()["history.json"] as { entries: { sha: string }[] };
    expect(history.entries.map((e) => e.sha)).toEqual([AFTER, "3".repeat(40)]);
    expect(
      api.requests
        .filter((r) => r.method === "PATCH")
        .every((r) => (r.body as { force: boolean }).force === false),
    ).toBe(true);
  });

  it("TC-BDG-007 / TC-SEC-081 refuses pull_request, workflow_run and other branches; data untouched", async () => {
    for (const s of [
      step({ event: "pull_request", payload: prPayload() }),
      step({ event: "workflow_run", payload: {} }),
      step({ payload: pushPayload(BEFORE, AFTER, "refs/heads/feature") }),
    ]) {
      s.writeResults(scored(1, 1));
      const result = await runStep(s);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("WF-E210");
    }
    expect(api.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("TC-BDG-013 refuses the default branch, unsafe names and protected branches", async () => {
    api.refs.set("badges", "0".repeat(40));
    api.protectedBranches.add("badges");
    for (const branch of ["main", "../x", ".github/x", "badges"]) {
      const s = step({ inputs: { "badge-branch": branch } });
      s.writeResults(scored(1, 1));
      const result = await runStep(s);
      expect(result.code, branch).toBe(2);
    }
    expect(api.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("TC-BDG-008 / TC-SEC-083 an invalid history restarts with a notice", async () => {
    const seed = step();
    seed.writeResults(scored(5, 10));
    await runStep(seed);
    const blob = [...api.objects.entries()].find(
      ([, o]) => o.kind === "blob" && o.bytes.toString().includes("entries"),
    );
    if (blob === undefined || blob[1].kind !== "blob") {
      throw new Error("no history blob");
    }
    api.objects.set(blob[0], {
      ...blob[1],
      bytes: Buffer.from(
        '{"schemaVersion":1,"entries":[{"sha":"<script>","date":"x","caught":9,"scored":1}]}',
      ),
    });
    const s = step({ payload: pushPayload(BEFORE, "4".repeat(40)) });
    s.writeResults(scored(7, 10, "4".repeat(40)));
    const result = await runStep(s);
    expect(result.stdout).toContain("starting a fresh history");
    expect((branchFiles()["history.json"] as { entries: unknown[] }).entries).toHaveLength(1);
  });

  it("TC-BDG-009 a push with nothing scored, an error run or no results adds nothing", async () => {
    for (const results of [
      makeReport({ head: AFTER }),
      makeReport({ head: AFTER, error: { code: "WF-E312", class: "repo" } }),
      null,
    ]) {
      const s = step();
      if (results !== null) {
        s.writeResults(results);
      }
      expect((await runStep(s)).code).toBe(0);
    }
    expect(api.refs.has("wouldfail-data")).toBe(false);
  });

  it("TC-BDG-004 (OQ-17) out-of-schema thresholds: no entry, a notice, badge unknown", async () => {
    const report = scored(5, 5);
    const s = step();
    s.writeResults({
      ...report,
      run: { ...report.run, thresholds: { ...report.run.thresholds, warnBelow: 1.5 } },
    });
    const result = await runStep(s);
    expect(result.stdout).toContain("badge shows unknown");
    expect(branchFiles()).toEqual({
      "badge.json": {
        schemaVersion: 1,
        label: "test strength",
        message: "unknown",
        color: "lightgrey",
      },
      "history.json": { schemaVersion: 1, entries: [] },
    });
  });

  it("TC-BDG-013 / M3 refuses a badge branch that holds other files, and gh-pages by name; never replaces the tree", async () => {
    const post = async (path: string, body: unknown) =>
      (await fetch(`${url}/repos/acme/widgets/git/${path}`, {
        method: "POST",
        headers: { authorization: "Bearer badge-token", "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((r) => r.json())) as { sha: string };
    const blob = await post("blobs", {
      content: Buffer.from("<h1>site</h1>").toString("base64"),
      encoding: "base64",
    });
    const tree = await post("trees", {
      tree: [{ path: "index.html", mode: "100644", type: "blob", sha: blob.sha }],
    });
    const site = await post("commits", { message: "site", tree: tree.sha, parents: [] });
    for (const branch of ["site", "gh-pages"]) {
      api.refs.set(branch, site.sha);
      const s = step({ inputs: { "badge-branch": branch } });
      s.writeResults(scored(25, 25));
      const result = await runStep(s);
      expect(result.code, branch).toBe(2);
      expect(result.stderr).toContain("WF-E201");
      expect(result.stderr).toContain(branch === "site" ? "index.html" : "reserved");
      expect(api.refs.get(branch)).toBe(site.sha);
    }
  });

  it("TC-BDG-020 / m2 / P7-15 results for another commit, another run or none passed: no entry", async () => {
    const other = step();
    other.writeResults(scored(25, 25, "9".repeat(40)));
    expect((await runStep(other)).stdout).toContain("not for the pushed commit");
    const planted = step();
    planted.writeResults({ ...scored(25, 25), run: { ...scored(25, 25).run, nonce: null } });
    expect((await runStep(planted)).stdout).toContain("not written by this run's step");
    expect(branchFiles()).toEqual({
      "badge.json": {
        schemaVersion: 1,
        label: "test strength",
        message: "unknown",
        color: "lightgrey",
      },
      "history.json": { schemaVersion: 1, entries: [] },
    });
    const tip = api.refs.get("wouldfail-data");
    const unbound = step({ inputs: { "run-nonce": "" } });
    unbound.writeResults(scored(25, 25));
    expect((await runStep(unbound)).stdout).toContain("passed no run-nonce");
    expect(api.refs.get("wouldfail-data")).toBe(tip);
  });

  it("TC-BDG-019 / M2 a push that fails a gate (analyze job failed) is recorded; a PASS from a failed job is not", async () => {
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
    const weak = step();
    weak.writeResults({
      ...scored(5, 25),
      summary: { ...scored(5, 25).summary, verdict: "fail", scoreVerdict: "fail" },
    });
    await runStep(weak);
    expect(branchFiles()["history.json"]).toEqual({
      schemaVersion: 1,
      entries: [{ sha: AFTER, date: "2026-12-11T10:00:00Z", caught: 5, scored: 25 }],
    });
    const forged = step({ payload: pushPayload(BEFORE, "7".repeat(40)) });
    forged.writeResults(scored(25, 25, "7".repeat(40)));
    const result = await runStep(forged);
    expect(result.stdout).toContain("cannot vouch for a pass verdict");
    expect((branchFiles()["history.json"] as { entries: unknown[] }).entries).toHaveLength(1);
  });

  it("TC-BDG-019 / D-M1 a warn push that fails a failOn: warn gate is recorded, not unknown", async () => {
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
    const s = step();
    const base = scored(15, 25);
    s.writeResults({
      ...base,
      run: { ...base.run, mode: "gate", failOn: "warn" },
      summary: { ...base.summary, verdict: "warn", scoreVerdict: "warn" },
    });
    await runStep(s);
    expect(branchFiles()["history.json"]).toEqual({
      schemaVersion: 1,
      entries: [{ sha: AFTER, date: "2026-12-11T10:00:00Z", caught: 15, scored: 25 }],
    });
    expect((branchFiles()["badge.json"] as { message: string }).message).toBe("60%");
  });

  it("TC-BDG-011 a lost ref race is retried once, then reported; never half-written", async () => {
    const seed = step();
    seed.writeResults(scored(1, 1));
    await runStep(seed);
    const tip = api.refs.get("wouldfail-data");
    let conflicts = 1;
    const racing: FetchLike = (target, init) => {
      if (init.method === "PATCH" && conflicts > 0) {
        conflicts--;
        return Promise.resolve({
          status: 422,
          headers: { get: () => null },
          text: () => Promise.resolve('{"message":"Update is not a fast forward"}'),
        });
      }
      return fetch(target, init);
    };
    const once = step({ payload: pushPayload(BEFORE, "5".repeat(40)) });
    once.writeResults(scored(1, 1, "5".repeat(40)));
    await runStep(once, undefined, { fetch: racing });
    expect(api.refs.get("wouldfail-data")).not.toBe(tip);
    const moved = api.refs.get("wouldfail-data");
    conflicts = 2;
    const twice = step({ payload: pushPayload(BEFORE, "6".repeat(40)) });
    twice.writeResults(scored(1, 1, "6".repeat(40)));
    const result = await runStep(twice, undefined, { fetch: racing });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("moved twice");
    expect(api.refs.get("wouldfail-data")).toBe(moved);
  });
});
