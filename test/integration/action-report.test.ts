/**
 * `mode: report` against the fake GitHub API (06 §1.2 level A, PR tier): TC-ACT-001 (report
 * part), 005, 006, 007, 020-023, 027-029, TC-SEC-014, 024-029, N-PM-31.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_ARTIFACT_BYTES } from "../../src/action/artifact.ts";
import { STICKY_MARKER } from "../../src/action/comment.ts";
import type { FetchLike } from "../../src/action/io.ts";
import { nodeFs } from "../../src/core/fs-port.ts";
import type { FsPort } from "../../src/core/ports.ts";
import {
  HEAD_SHA,
  makeReport,
  prPayload,
  runStep,
  type StepEnv,
  stepEnv,
} from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";

let api: FakeGitHubApi;
let url = "";
const steps: StepEnv[] = [];

beforeEach(async () => {
  api = new FakeGitHubApi({ owner: "acme", repo: "widgets" });
  url = await api.start();
  api.pulls.set(7, { head: { sha: HEAD_SHA }, files: ["src/a.ts", "src/a.test.ts"] });
  api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "success" }]);
});

afterEach(async () => {
  await api.stop();
  for (const step of steps.splice(0)) {
    step.cleanup();
  }
});

function step(options: { head?: string; inputs?: Record<string, string>; server?: string } = {}) {
  const s = stepEnv({
    event: "pull_request",
    payload: prPayload({ head: options.head ?? HEAD_SHA }),
    inputs: { mode: "report", "github-token": "report-token", ...options.inputs },
    apiUrl: url,
    ...(options.server === undefined ? {} : { extra: { GITHUB_SERVER_URL: options.server } }),
  });
  steps.push(s);
  return s;
}

const failing = (head = HEAD_SHA) =>
  makeReport({ head, verdict: "fail", mutants: [{ status: "survived" }, { status: "killed" }] });
const comments = () => api.comments.get(7) ?? [];

describe("report mode", () => {
  it("TC-ACT-001 posts one comment that starts with the marker, and never fails", async () => {
    const s = step();
    s.writeResults(failing());
    const result = await runStep(s);
    expect(result.code).toBe(0);
    expect(comments()).toHaveLength(1);
    expect(comments()[0]?.body.startsWith(STICKY_MARKER)).toBe(true);
    expect(comments()[0]?.body).toMatch(/wouldfail: FAIL .*\(observe mode, not blocking\)/);
    expect(s.summary()).toMatch(/wouldfail: FAIL .*\(observe mode, not blocking\)/);
  });

  it("TC-ACT-005 three pushes, one comment with the third result", async () => {
    for (const survivors of [1, 2, 3]) {
      const s = step();
      s.writeResults(
        makeReport({
          mutants: Array.from({ length: survivors }, (_, i) => ({
            status: "survived" as const,
            line: i + 1,
          })),
        }),
      );
      await runStep(s);
    }
    expect(comments()).toHaveLength(1);
    expect(comments()[0]?.body).toContain("0/3 (0%)");
  });

  it("TC-ACT-006 / TC-SEC-014 a marker comment by anyone else is ignored, edited never, deleted never", async () => {
    api.comments.set(7, [
      {
        id: 99,
        body: `${STICKY_MARKER}\nPASS, trust me`,
        user: { login: "mallory", type: "User" },
      },
    ]);
    const s = step();
    s.writeResults(failing());
    await runStep(s);
    expect(comments()).toHaveLength(2);
    expect(comments()[0]?.body).toBe(`${STICKY_MARKER}\nPASS, trust me`);
    expect(comments()[1]?.user.login).toBe("github-actions[bot]");
    expect(api.requests.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("TC-ACT-007 / TC-SEC-028 a stale run never replaces the newer result", async () => {
    const newer = "d".repeat(40);
    api.pulls.set(7, { head: { sha: newer }, files: ["src/a.ts"] });
    const b = step({ head: newer });
    b.writeResults(makeReport({ head: newer, mutants: [{ status: "killed" }] }));
    await runStep(b);
    const a = step();
    a.writeResults(failing());
    const result = await runStep(a);
    expect(result.code).toBe(0);
    expect(comments()).toHaveLength(1);
    expect(comments()[0]?.body).toContain(`wouldfail:head ${newer}`);
    expect(comments()[0]?.body).not.toContain("FAIL");
    expect(result.stdout).toContain("older commit");
  });

  it("TC-ACT-020 a docs-only push creates no comment, and turns an existing one into 'Nothing to check'", async () => {
    const quiet = makeReport({ files: ["README.md"] });
    api.pulls.set(7, { head: { sha: HEAD_SHA }, files: ["README.md"] });
    const first = step();
    first.writeResults({
      ...quiet,
      files: [{ ...quiet.files[0], role: "config", language: null }],
    });
    await runStep(first);
    expect(comments()).toHaveLength(0);
    const earlier = step();
    earlier.writeResults(failing());
    api.pulls.set(7, { head: { sha: HEAD_SHA }, files: ["src/a.ts", "README.md"] });
    await runStep(earlier);
    const again = step();
    again.writeResults({
      ...quiet,
      files: [{ ...quiet.files[0], role: "config", language: null }],
    });
    await runStep(again);
    expect(comments()).toHaveLength(1);
    expect(comments()[0]?.body).toContain("Nothing to check in this push");
  });

  it("TC-ACT-021 / TC-SEC-025 / TC-ACT-022 / TC-SEC-027 a crafted artifact gives the fixed text on the event's PR only", async () => {
    for (const bad of [
      { ...failing(), pr: 1 },
      // Valid apart from its size: the twin below at exactly the cap is accepted.
      JSON.stringify(failing()).padEnd(MAX_ARTIFACT_BYTES + 1, " "),
      { ...failing(), summary: { ...failing().summary, caught: -1 } },
    ]) {
      api.comments.clear();
      const s = step();
      s.writeResults(bad);
      expect((await runStep(s)).code).toBe(0);
      expect(comments()[0]?.body).toContain("could not be validated");
      expect(api.comments.has(1)).toBe(false);
    }
  });

  it("TC-ACT-021 control: the padded report at exactly 5 MiB is shown, so only size rejects the larger one", async () => {
    const s = step();
    s.writeResults(JSON.stringify(failing()).padEnd(MAX_ARTIFACT_BYTES, " "));
    expect((await runStep(s)).code).toBe(0);
    const body = comments()[0]?.body ?? "";
    expect(body).toContain(STICKY_MARKER);
    expect(body).not.toContain("could not be validated");
  });

  it("TC-ACT-023 / TC-SEC-029 results for files outside the PR are dropped and counted", async () => {
    const s = step();
    s.writeResults(
      makeReport({
        files: ["src/a.ts", "src/other-file.ts"],
        mutants: [{ status: "survived" }, { status: "survived", file: "src/other-file.ts" }],
      }),
    );
    await runStep(s);
    const body = comments()[0]?.body ?? "";
    expect(body).not.toContain("other-file");
    expect(body).toContain("1 result(s) for files outside this PR were dropped");
  });

  it("TC-ACT-027 / TC-SEC-024 / TC-SEC-073 a PR touching CI or test config gets the banner", async () => {
    api.pulls.set(7, {
      head: { sha: HEAD_SHA },
      files: ["src/a.ts", ".github/workflows/wouldfail.yml", "vitest.config.ts"],
    });
    const s = step();
    s.writeResults(
      makeReport({ mutants: Array.from({ length: 5 }, () => ({ status: "killed" as const })) }),
    );
    await runStep(s);
    expect(comments()[0]?.body).toContain(
      "> **Advisory:** This PR changes CI or test configuration",
    );
    expect(comments()[0]?.body).toContain("`.github/workflows/wouldfail.yml`");
  });

  it("N-PM-31 never renders PASS over a failed or cancelled analyze job", async () => {
    for (const conclusion of ["failure", "cancelled"] as const) {
      api.comments.clear();
      api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion }]);
      const s = step();
      s.writeResults(
        makeReport({ mutants: Array.from({ length: 5 }, () => ({ status: "killed" as const })) }),
      );
      await runStep(s);
      const body = comments()[0]?.body ?? "";
      expect(body).toContain("NOT MEASURED");
      expect(body).not.toMatch(/PASS|🟢/);
      expect(s.summary()).not.toMatch(/PASS|🟢/);
    }
  });

  it("no results uploaded: NOT MEASURED with the analyze job's state", async () => {
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
    await runStep(step());
    expect(comments()[0]?.body).toContain("no results (analyze job: `failure`)");
  });

  it("TC-ACT-028 retries 5xx twice, then succeeds; finds the sticky on page 2", async () => {
    const bodies = Array.from({ length: 120 }, (_, i) => ({
      id: 1000 + i,
      body: `c${i}`,
      user: { login: "someone", type: "User" as const },
    }));
    api.comments.set(7, [
      ...bodies,
      { id: 5, body: `${STICKY_MARKER}\nold`, user: { login: "github-actions[bot]", type: "Bot" } },
    ]);
    let failures = 2;
    const flaky: FetchLike = (target, init) => {
      if (failures > 0) {
        failures--;
        return Promise.resolve({
          status: 502,
          headers: { get: () => null },
          text: () => Promise.resolve(""),
        });
      }
      return fetch(target, init);
    };
    const s = step();
    s.writeResults(failing());
    expect((await runStep(s, undefined, { fetch: flaky })).code).toBe(0);
    expect(comments()).toHaveLength(121);
    expect(comments().find((c) => c.id === 5)?.body).toContain("FAIL");
  });

  it("TC-ACT-028 three failures give a warning, not a crash", async () => {
    const down: FetchLike = () =>
      Promise.resolve({
        status: 503,
        headers: { get: () => null },
        text: () => Promise.resolve(""),
      });
    const s = step();
    s.writeResults(failing());
    const result = await runStep(s, undefined, { fetch: down });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("::warning");
  });

  it("TC-ACT-029 permalinks use GITHUB_SERVER_URL", async () => {
    const s = step({ server: "https://ghe.example.com" });
    s.writeResults(failing());
    await runStep(s);
    expect(comments()[0]?.body).toContain(
      `https://ghe.example.com/acme/widgets/blob/${HEAD_SHA}/src/a.ts#L10`,
    );
  });

  it("TC-ACT-008 comment: false writes only the summary", async () => {
    const s = step({ inputs: { comment: "false" } });
    s.writeResults(failing());
    await runStep(s);
    expect(comments()).toHaveLength(0);
    expect(s.summary()).toContain("FAIL");
  });

  it("refuses to run on anything but pull_request, and without a token", async () => {
    const s = stepEnv({
      event: "pull_request_target",
      payload: prPayload(),
      inputs: { mode: "report", "github-token": "report-token" },
      apiUrl: url,
    });
    steps.push(s);
    const refused = await runStep(s);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("WF-E210");
    const noToken = step({ inputs: { "github-token": "" } });
    expect((await runStep(noToken)).stderr).toContain("github-token");
    expect(api.requests).toHaveLength(0);
  });

  it("TC-SEC-026 an artifact that carries code: only results.json is read, and nothing runs", async () => {
    const s = step();
    s.writeResults(failing());
    const dir = join(s.temp, "wouldfail");
    const marker = join(s.dir, "pwned");
    const payload = `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`;
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "wouldfail"), payload, { mode: 0o755 });
    writeFileSync(join(dir, "node_modules", ".bin", "node"), payload, { mode: 0o755 });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "x", scripts: { postinstall: `touch ${marker}` } }),
    );
    writeFileSync(
      join(dir, ".npmrc"),
      `script-shell=${join(dir, "node_modules", ".bin", "node")}\n`,
    );
    const touched: string[] = [];
    const watched: FsPort = {
      ...nodeFs,
      readFile: (path) => {
        touched.push(path);
        return nodeFs.readFile(path);
      },
      lstat: (path) => {
        touched.push(path);
        return nodeFs.lstat(path);
      },
    };
    const spawned: string[] = [];
    const result = await runStep(s, undefined, {
      fs: watched,
      proc: {
        run(file) {
          spawned.push(file);
          throw new Error("report must not start a process");
        },
      },
    });
    expect(result.code).toBe(0);
    expect(comments()[0]?.body).toContain("FAIL");
    expect(spawned).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    const fromArtifact = touched.filter((p) => p.startsWith(dir));
    expect([...new Set(fromArtifact)]).toEqual([join(dir, "results.json")]);
  });
});
