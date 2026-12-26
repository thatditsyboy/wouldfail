/**
 * The read-only job fails closed (Phase 7 review B1, M1, m1, m5, m6; P7-15, P7-16): a signal or
 * a crash never leaves a green gate or a planted results.json behind, report and badge use only
 * the results this run's analyze step wrote, a scope failure before the mode is known never falls
 * back to observe, a late run never overwrites a newer comment, a precheck tamper error reaches
 * the comment, and the comment is the `--format markdown` output (TC-REP-051).
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArtifact } from "../../src/action/artifact.ts";
import { STICKY_MARKER } from "../../src/action/comment.ts";
import { type ActionEngine, defaultEngine, scopeWithGit } from "../../src/action/engine.ts";
import { renderAs } from "../../src/cli/run.ts";
import { WouldfailError } from "../../src/core/errors.ts";
import { nodeTreeFs } from "../../src/core/fs-port.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  FakeTrap,
  makeReport,
  prPayload,
  runStep,
  type StepEnv,
  stepEnv,
} from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { numbered } from "../harness/git-fixtures.ts";

const cleanups: Array<() => void> = [];
let api: FakeGitHubApi;
let url = "";

beforeEach(async () => {
  api = new FakeGitHubApi({ owner: "acme", repo: "widgets" });
  url = await api.start();
});

afterEach(async () => {
  await api.stop();
  for (const clean of cleanups.splice(0)) {
    clean();
  }
});

function repo(config?: string, extraHead: Record<string, string> = {}): FixtureRepo {
  const r = createFixtureRepo({
    base: {
      "src/a.ts": numbered(20),
      ...(config === undefined ? {} : { "wouldfail.config.json": config }),
    },
    head: {
      "src/a.ts": numbered(20, (i) => (i === 10 ? "export const v10 = 1000;" : undefined)),
      ...extraHead,
    },
  });
  cleanups.push(() => r.cleanup());
  return r;
}

function analyzeStep(r: FixtureRepo, inputs: Record<string, string> = {}): StepEnv {
  const s = stepEnv({
    event: "pull_request",
    payload: prPayload({ base: r.baseSha, head: r.headSha }),
    inputs: { mode: "analyze", ...inputs },
    workspace: r.dir,
    extra: { HOME: r.home },
  });
  cleanups.push(() => s.cleanup());
  return s;
}

/** The report job of the same run, with what the analyze job uploaded and its job output. */
function reportStep(r: FixtureRepo, from: StepEnv | null, nonce: string | undefined): StepEnv {
  const s = stepEnv({
    event: "pull_request",
    payload: prPayload({ base: r.baseSha, head: r.headSha }),
    inputs: {
      mode: "report",
      "github-token": "report-token",
      ...(nonce === undefined ? { "run-nonce": "" } : { "run-nonce": nonce }),
    },
    apiUrl: url,
  });
  cleanups.push(() => s.cleanup());
  if (from !== null) {
    s.writeResults(readFileSync(join(from.temp, "wouldfail", "results.json"), "utf8"));
  }
  return s;
}

function results(s: StepEnv): ReportV1 {
  return JSON.parse(readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8")) as ReportV1;
}

const heading = (body: string) => body.split("\n").find((l) => l.startsWith("### ")) ?? "";

/** What a PR's code would plant: a schema-valid PASS for the right head. */
const forged = (head: string) =>
  makeReport({ head, mode: "gate", mutants: [{ status: "killed" }], nonce: null });

/** runWithPipeline after a signal: the trap saw it, and `run` rejects with WF-E325. */
function signalledBy(trap: FakeTrap, plant: () => void): ActionEngine {
  return {
    ...defaultEngine,
    run() {
      plant();
      trap.signal("SIGTERM");
      return Promise.reject(new WouldfailError("WF-E325", "the run was interrupted by a signal"));
    },
  };
}

describe("B1: a signal or a planted results.json never shows PASS", () => {
  it("TC-ACT-043 a test that plants a PASS and SIGTERMs wouldfail: exit 143 in both modes, error results, NOT MEASURED", async () => {
    for (const config of ['{ "mode": "gate" }', '{ "mode": "observe" }']) {
      const r = repo(config);
      const s = analyzeStep(r);
      const trap = new FakeTrap();
      const engine = signalledBy(trap, () => s.writeResults(forged(r.headSha)));
      const result = await runStep(s, engine, { trap });
      expect(result.code, config).toBe(143);
      expect(trap.installed).toBe(false);
      const written = results(s);
      expect(written.summary.verdict).toBe("error");
      expect(written.summary.error?.code).toBe("WF-E325");
      expect(written.summary.error?.message).toContain("SIGTERM");
      expect(written.run.nonce).toBe(s.output().get("run-nonce"));
      expect(parseArtifact(Buffer.from(JSON.stringify(written))).kind).toBe("ok");
      expect(heading(s.summary())).toContain("NOT MEASURED");
      expect(s.summary()).not.toMatch(/PASS|🟢/);

      // The report job: analyze failed (exit 143), the artifact is this run's error results.
      api.pulls.set(7, { head: { sha: r.headSha }, files: ["src/a.ts"] });
      api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
      api.comments.delete(7);
      await runStep(reportStep(r, s, s.output().get("run-nonce")));
      const body = api.comments.get(7)?.[0]?.body ?? "";
      expect(heading(body), config).toContain("NOT MEASURED");
      expect(body).not.toMatch(/PASS|🟢/);
    }
  });

  it("TC-ACT-042 a planted results.json and a thrown engine error: the planted file is gone before scope and after the run", async () => {
    const r = repo('{ "mode": "gate" }');
    const s = analyzeStep(r);
    s.writeResults(forged(r.headSha));
    let seen = "";
    const result = await runStep(s, {
      ...defaultEngine,
      run() {
        const path = join(s.temp, "wouldfail", "results.json");
        seen = existsSync(path) ? readFileSync(path, "utf8") : "absent";
        return Promise.reject(new Error("boom"));
      },
    });
    // P7-19: an internal error fails a gate closed (exit 4, its own code).
    expect(result.code).toBe(4);
    expect(seen).toBe("absent");
    const written = results(s);
    expect(written.summary.verdict).toBe("error");
    expect(written.run.nonce).toBe(s.output().get("run-nonce"));
  }, 60_000);

  it("TC-ACT-042 / TC-ACT-021 report renders a planted PASS over a successful analyze job as NOT MEASURED (no nonce, another nonce, none passed)", async () => {
    const r = repo();
    api.pulls.set(7, { head: { sha: r.headSha }, files: ["src/a.ts"] });
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "success" }]);
    const cases: Array<[unknown, string | undefined, string]> = [
      [forged(r.headSha), `42.1.${"cd".repeat(16)}`, "could not be validated"],
      [
        {
          ...forged(r.headSha),
          run: { ...forged(r.headSha).run, nonce: `42.1.${"ef".repeat(16)}` },
        },
        `42.1.${"cd".repeat(16)}`,
        "could not be validated",
      ],
      [
        {
          ...forged(r.headSha),
          run: { ...forged(r.headSha).run, nonce: `41.1.${"cd".repeat(16)}` },
        },
        `41.1.${"cd".repeat(16)}`,
        "could not be validated",
      ],
      [
        {
          ...forged(r.headSha),
          run: { ...forged(r.headSha).run, nonce: `42.1.${"cd".repeat(16)}` },
        },
        undefined,
        "no results",
      ],
    ];
    for (const [planted, nonce, text] of cases) {
      api.comments.delete(7);
      const s = reportStep(r, null, nonce);
      s.writeResults(planted);
      const result = await runStep(s);
      const body = api.comments.get(7)?.[0]?.body ?? "";
      expect(heading(body)).toContain("NOT MEASURED");
      expect(heading(body)).toContain(text);
      expect(body).not.toMatch(/PASS|🟢/);
      expect(result.stdout).toContain("nothing from results.json is shown");
    }
  });

  it("TC-ACT-042 a symlink at $RUNNER_TEMP/wouldfail is moved aside, never followed", async () => {
    const r = repo();
    const s = analyzeStep(r);
    const target = join(s.dir, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "results.json"), "kept");
    symlinkSync(target, join(s.temp, "wouldfail"));
    await runStep(s, { ...defaultEngine, run: () => Promise.reject(new Error("boom")) });
    expect(readFileSync(join(target, "results.json"), "utf8")).toBe("kept");
    expect(lstatSync(join(s.temp, "wouldfail")).isDirectory()).toBe(true);
    expect(results(s).summary.verdict).toBe("error");
  }, 60_000);

  it("TC-ACT-042 an uncaught crash writes error results and a failing exit code", async () => {
    const r = repo();
    const s = analyzeStep(r);
    const trap = new FakeTrap();
    let code: number | null = null;
    await runStep(
      s,
      {
        ...defaultEngine,
        run(req) {
          code = trap.crash(new Error("thrown from a timer"));
          return Promise.resolve(makeReport({ head: req.headSha }));
        },
      },
      { trap },
    );
    expect(code).toBe(4);
    expect(results(s).summary.error?.message).toContain("thrown from a timer");
  }, 60_000);

  it("TC-ACT-043 a signal during precheck: exit 143 and error results", async () => {
    const r = repo();
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: r.baseSha, head: r.headSha }),
      inputs: { mode: "precheck" },
      workspace: r.dir,
      extra: { HOME: r.home },
    });
    cleanups.push(() => s.cleanup());
    const trap = new FakeTrap();
    const result = await runStep(
      s,
      {
        ...defaultEngine,
        scope(req) {
          trap.signal("SIGINT");
          return scopeWithGit(req);
        },
      },
      { trap },
    );
    expect(result.code).toBe(130);
    expect(results(s).summary.error?.code).toBe("WF-E325");
    expect(results(s).summary.error?.message).toContain("SIGINT");
  }, 60_000);
});

describe("TC-ACT-044 / M1: a failure before the mode is known never falls back to observe", () => {
  const unreached = () => Promise.reject(new Error("unreached"));

  it("a base config that says gate but fails validation exits 2 (WF-E204, WF-E203)", async () => {
    for (const [config, code] of [
      ['{ "mode": "gate", "thresholds": { "warnBelow": 0.5, "failBelow": 0.7 } }', "WF-E204"],
      ['{ "mode": "gate", "failon": "warn" }', "WF-E203"],
    ] as const) {
      const r = repo(config);
      const s = analyzeStep(r);
      const result = await runStep(s, { ...defaultEngine, run: unreached });
      expect(result.code, config).toBe(2);
      expect(results(s).summary.error?.code).toBe(code);
      expect(heading(s.summary())).toContain("NOT MEASURED");
    }
  });

  it("the same broken config in observe mode stays green and says NOT MEASURED", async () => {
    const r = repo('{ "mode": "observe", "failon": "warn" }');
    const s = analyzeStep(r);
    const result = await runStep(s, { ...defaultEngine, run: unreached });
    expect(result.code).toBe(0);
    expect(heading(s.summary())).toContain("NOT MEASURED");
  });

  it("a base config whose mode cannot be read fails closed with the error code", async () => {
    const r = repo('{ "mode": "gate", ');
    const s = analyzeStep(r);
    const result = await runStep(s, { ...defaultEngine, run: unreached });
    expect(result.code).toBe(2);
    expect(results(s).summary.error?.code).toBe("WF-E206");
    expect(result.stdout).toContain("failing closed");
  });

  it("an engine that cannot tell the mode fails closed; the gate-mode input alone decides gate", async () => {
    const r = repo();
    const throwing: ActionEngine = {
      scope() {
        throw new WouldfailError("WF-E311", "no merge base: history is missing");
      },
      run: unreached,
    };
    expect((await runStep(analyzeStep(r), throwing)).code).toBe(3);
    const gated = await runStep(
      analyzeStep(r, { "gate-mode": "gate", "fail-on-error": "true" }),
      throwing,
    );
    expect(gated.code).toBe(3);
  });

  it("fail-on-error: true with a scope error and a gate base config fails (exit 3); without it the gate stays green", async () => {
    const r = repo('{ "mode": "gate" }');
    const throwing: ActionEngine = {
      ...defaultEngine,
      scope() {
        throw new WouldfailError("WF-E311", "no merge base: history is missing");
      },
      run: unreached,
    };
    const strict = analyzeStep(r, { "fail-on-error": "true" });
    expect((await runStep(strict, throwing)).code).toBe(3);
    expect(results(strict).run.mode).toBe("gate");
    const soft = analyzeStep(r);
    expect((await runStep(soft, throwing)).code).toBe(0);
    expect(heading(soft.summary())).toContain("NOT MEASURED");
  });

  it("contrast: a malformed input exits 2 in observe mode", async () => {
    const r = repo();
    const s = analyzeStep(r, { "fail-on-error": "yes" });
    expect((await runStep(s, { ...defaultEngine, run: unreached })).code).toBe(2);
    expect(results(s).summary.error?.code).toBe("WF-E201");
  });
});

describe("TC-ACT-045 / P7-19: an internal error fails a gate closed", () => {
  const boom = { ...defaultEngine, run: () => Promise.reject(new Error("boom")) };

  it("a thrown internal error in gate mode exits non-zero, whatever fail-on-error says, and names the bug", async () => {
    for (const inputs of [{}, { "fail-on-error": "false" }, { "fail-on-error": "true" }]) {
      const r = repo('{ "mode": "gate" }');
      const s = analyzeStep(r, inputs);
      const result = await runStep(s, boom);
      expect(result.code).toBe(4);
      const written = results(s);
      expect(written.summary.error?.code).toBe("WF-E401");
      expect(written.summary.error?.hint).toContain("bug in wouldfail");
      expect(heading(s.summary())).toContain("NOT MEASURED");
      expect(s.summary()).toContain("issues/new");
      expect(s.summary()).toContain("re-run the job");
      expect(result.stdout).toContain(
        "::warning title=wouldfail%3A internal error%2C gate failed closed::This is a bug in wouldfail",
      );
    }
  });

  it("a report-carried internal error in gate mode exits 1, and the comment says how to unblock", async () => {
    const r = repo('{ "mode": "gate" }');
    const s = analyzeStep(r);
    const result = await runStep(s, {
      ...defaultEngine,
      run: (req) =>
        Promise.resolve(
          makeReport({
            head: req.headSha,
            mode: "gate",
            error: { code: "WF-E402", class: "internal" },
          }),
        ),
    });
    expect(result.code).toBe(1);
    api.pulls.set(7, { head: { sha: r.headSha }, files: ["src/a.ts"] });
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
    await runStep(reportStep(r, s, s.output().get("run-nonce")));
    const body = api.comments.get(7)?.[0]?.body ?? "";
    expect(heading(body)).toContain("NOT MEASURED");
    expect(body).toContain("bug in wouldfail");
    expect(body).toContain('"mode": "observe"');
  });

  it("P2-W8 WF-E322 of class internal (the base already fails so) is exempt: green, NOT MEASURED, no bug note", async () => {
    const r = repo('{ "mode": "gate" }');
    const s = analyzeStep(r);
    const result = await runStep(s, {
      ...defaultEngine,
      run: (req) =>
        Promise.resolve(
          makeReport({
            head: req.headSha,
            mode: "gate",
            error: { code: "WF-E322", class: "internal" },
          }),
        ),
    });
    expect(result.code).toBe(0);
    expect(heading(s.summary())).toContain("NOT MEASURED");
    expect(s.summary()).not.toContain("bug in wouldfail");
    expect(results(s).summary.error?.hint).not.toContain("bug in wouldfail");
    expect(result.stdout).not.toContain("gate failed closed");
  });

  it("observe mode is unchanged: a thrown internal error stays green and NOT MEASURED", async () => {
    const r = repo('{ "mode": "observe" }');
    const s = analyzeStep(r);
    expect((await runStep(s, boom)).code).toBe(0);
    expect(heading(s.summary())).toContain("NOT MEASURED");
    expect(results(s).summary.error?.hint).not.toContain("bug in wouldfail");
  });
});

describe("D-M1: a gate that fails on warn is shown and recorded", () => {
  it("the comment shows the WARN of a failed analyze job whose gate fails on warn", async () => {
    const r = repo('{ "mode": "gate", "failOn": "warn" }');
    const s = analyzeStep(r);
    const result = await runStep(s, {
      ...defaultEngine,
      run: (req) =>
        Promise.resolve(
          makeReport({
            head: req.headSha,
            mode: "gate",
            failOn: "warn",
            verdict: "warn",
            mutants: [{ status: "killed" }, { status: "survived", line: 12 }],
          }),
        ),
    });
    expect(result.code).toBe(1);
    api.pulls.set(7, { head: { sha: r.headSha }, files: ["src/a.ts"] });
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
    await runStep(reportStep(r, s, s.output().get("run-nonce")));
    const body = api.comments.get(7)?.[0]?.body ?? "";
    expect(heading(body)).toContain("WARN");
    expect(heading(body)).not.toContain("NOT MEASURED");
  });
});

describe("m1, m5, m6: the sticky comment", () => {
  it("m1 a late run for an older head never overwrites a newer stale result", async () => {
    const [A, B, C] = ["a".repeat(40), "e".repeat(40), "f".repeat(40)];
    api.pulls.set(7, { head: { sha: C }, files: ["src/a.ts"] });
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "success" }]);
    const newer = `${STICKY_MARKER}\n<!-- wouldfail:head ${B} -->\nresult for B`;
    api.comments.set(7, [
      { id: 5, body: newer, user: { login: "github-actions[bot]", type: "Bot" } },
    ]);
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ head: A }),
      inputs: { mode: "report", "github-token": "report-token" },
      apiUrl: url,
    });
    cleanups.push(() => s.cleanup());
    s.writeResults(makeReport({ head: A, mutants: [{ status: "killed" }] }));
    const result = await runStep(s);
    expect(api.comments.get(7)?.[0]?.body).toBe(newer);
    expect(result.stdout).toContain("older commit");
  });

  it("m5 a precheck tamper error is named in the comment", async () => {
    const r = repo(undefined, { ".gitattributes": "src/a.ts linguist-generated\n" });
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: r.baseSha, head: r.headSha }),
      inputs: { mode: "precheck" },
      workspace: r.dir,
      extra: { HOME: r.home },
    });
    cleanups.push(() => s.cleanup());
    expect((await runStep(s, defaultEngine)).code).toBe(1);
    const written = results(s);
    expect(written.summary.verdict).toBe("fail");
    expect(written.tamper.some((t) => t.file === ".gitattributes" && t.severity === "error")).toBe(
      true,
    );
    api.pulls.set(7, { head: { sha: r.headSha }, files: ["src/a.ts", ".gitattributes"] });
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
    await runStep(reportStep(r, s, s.output().get("run-nonce")));
    const body = api.comments.get(7)?.[0]?.body ?? "";
    expect(heading(body)).toContain("FAIL");
    expect(body).toContain(".gitattributes");
    expect(body).not.toContain("no results");
  }, 60_000);

  it("TC-REP-051 the comment is the `--format markdown` output, minus the Action's head marker", async () => {
    const head = "c".repeat(40);
    const report = makeReport({
      head,
      mutants: [{ status: "survived" }, { status: "killed", line: 12 }],
      tamper: [{ rule: "T04", severity: "warn", file: "src/a.test.ts", line: 3 }],
      files: ["src/a.ts", "src/a.test.ts"],
    });
    api.pulls.set(7, { head: { sha: head }, files: ["src/a.ts", "src/a.test.ts"] });
    api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "success" }]);
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ head }),
      inputs: { mode: "report", "github-token": "report-token" },
      apiUrl: url,
    });
    cleanups.push(() => s.cleanup());
    s.writeResults(report);
    await runStep(s);
    const comment = api.comments.get(7)?.[0]?.body ?? "";
    const cli = renderAs(
      "markdown",
      report,
      {
        range: null,
        flags: {},
        context: "action",
        verbosity: "normal",
        logFormat: "text",
        configPath: null,
        policyFrom: null,
        noStrictBaseline: false,
      },
      {
        stdout: () => undefined,
        stderr: () => undefined,
        cwd: s.dir,
        env: s.env,
        fs: nodeTreeFs,
      },
    );
    const actionOnly = `<!-- wouldfail:head ${head} -->`;
    expect(comment.split("\n")).toContain(actionOnly);
    expect(
      comment
        .split("\n")
        .filter((l) => l !== actionOnly)
        .join("\n"),
    ).toBe(cli);
  });
});
