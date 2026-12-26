/**
 * `mode: precheck` and `mode: analyze` on real fixture repos, with the git-only scope from the
 * real pipeline and a stand-in for the Phase 3 run (06 §1.2 level A, PR tier): TC-ACT-002, 003,
 * 012, 013, 016 (analyze part), 018, TC-SEC-023, N-B6-1..4-ACT, N-PM-6 (git part), N-PM-9,
 * N-PM-11, N-PM-32, N-PM-36, N-W20-1, N-W20-2, TC-ERR-001e (WF-E210 shape).
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseArtifact } from "../../src/action/artifact.ts";
import {
  type ActionEngine,
  defaultEngine,
  type EngineRequest,
  PRECHECK_NO_PYTHON,
  scopeWithGit,
} from "../../src/action/engine.ts";
import { systemPythons } from "../../src/core/check.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { spawnSyncPort } from "../../src/git/exec.ts";
import {
  makeReport,
  noEngine,
  prPayload,
  pushPayload,
  runStep,
  type StepEnv,
  stepEnv,
} from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";
import {
  CALM,
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { numbered } from "../harness/git-fixtures.ts";
import { PYTHON } from "../harness/py-project.ts";
import { testPython } from "../harness/python.ts";

/** Under CI a missing pytest interpreter is a failure, never a skip (QA, C13). */
const SKIP_PY = PYTHON === undefined && process.env["CI"] === undefined;
function requirePython(): void {
  if (PYTHON === undefined) {
    throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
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

function step(
  r: FixtureRepo,
  options: { event?: string; payload?: unknown; inputs?: Record<string, string> } = {},
): StepEnv {
  const s = stepEnv({
    event: options.event ?? "pull_request",
    payload: options.payload ?? prPayload({ base: r.baseSha, head: r.headSha }),
    inputs: { mode: "analyze", ...options.inputs },
    workspace: r.dir,
    extra: { HOME: r.home },
  });
  cleanups.push(() => s.cleanup());
  return s;
}

/** The results.json the step left. */
function results(s: StepEnv): ReportV1 {
  return JSON.parse(readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8")) as ReportV1;
}

/** Real git-only scope; the run returns `report` (stamped with the request's head). */
function engine(
  report: (req: EngineRequest) => ReportV1,
  calls: EngineRequest[] = [],
): ActionEngine {
  return {
    scope: scopeWithGit,
    run(req) {
      calls.push(req);
      return Promise.resolve(report(req));
    },
  };
}

const failing = (req: EngineRequest, mode: "gate" | "observe" = "observe") =>
  makeReport({
    head: req.headSha,
    mode,
    verdict: "fail",
    mutants: [{ status: "survived" }, { status: "survived", line: 11 }],
  });

describe("analyze and precheck", () => {
  it("TC-ACT-002 / TC-SEC-023 / TC-ERR-001e privileged events fail closed, even with an 'allow' input", async () => {
    const r = repo();
    for (const event of ["pull_request_target", "issue_comment", "workflow_run"]) {
      for (const mode of ["analyze", "precheck"]) {
        const s = step(r, { event, inputs: { mode, "allow-privileged-trigger": "true" } });
        const result = await runStep(s, noEngine);
        expect(result.code).toBe(2);
        expect(result.stderr).toMatch(
          /^wouldfail: error WF-E210: mode: \w+ refuses the "\w+" event/,
        );
        expect(result.stderr).not.toMatch(/^\s+at /m);
        expect(result.stdout).toContain(
          'unknown input \\"allow-privileged-trigger\\"'.replace(/\\"/g, '"'),
        );
        // P7-15: even a refused event leaves error results of its own, never PASS.
        const written = results(s);
        expect(written.summary.verdict).toBe("error");
        expect(written.summary.error?.code).toBe("WF-E210");
      }
    }
  });

  it("TC-ACT-003 / TC-ACT-012 / TC-ACT-018 observe: range from the event, results written, job green", async () => {
    const r = repo();
    const calls: EngineRequest[] = [];
    const s = step(r);
    const result = await runStep(
      s,
      engine((req) => failing(req), calls),
    );
    expect(result.code).toBe(0);
    expect(calls[0]?.baseSha).toBe(r.baseSha);
    expect(calls[0]?.headSha).toBe(r.headSha);
    const written = parseArtifact(readFileSync(join(s.temp, "wouldfail", "results.json")));
    expect(written.kind).toBe("ok");
    expect(Object.fromEntries(s.output())).toMatchObject({
      verdict: "fail",
      "error-class": "",
      score: "0",
      survived: "2",
    });
    expect(s.summary()).toMatch(/wouldfail: FAIL .*\(observe mode, not blocking\)/);
    expect(result.stdout).toContain(
      "::warning file=src/a.ts,line=10,title=wouldfail%3A not noticed (boundary)::a > b → a >= b",
    );
  });

  it("TC-ACT-013 the base-ref config `mode: gate` fails the job on a fail verdict", async () => {
    const r = repo('{ "mode": "gate" }');
    const result = await runStep(
      step(r),
      engine((req) => failing(req, "gate")),
    );
    expect(result.code).toBe(1);
  });

  it("N-PM-32 loosening inputs are ignored with WF-W206 and one T08.input error; tightening applies", async () => {
    const r = repo('{ "mode": "gate", "thresholds": { "failBelow": 60 } }');
    const calls: EngineRequest[] = [];
    const s = step(r, {
      inputs: { "gate-mode": "observe", "fail-below": "0", "min-mutants": "20", budget: "900" },
    });
    const result = await runStep(
      s,
      engine(
        (req) => makeReport({ head: req.headSha, mode: "gate", mutants: [{ status: "killed" }] }),
        calls,
      ),
    );
    expect([...(calls[0]?.flags.keys() ?? [])]).toEqual(["budget"]);
    expect(result.stderr.match(/WF-W206/g)).toHaveLength(3);
    expect(result.stdout).toContain("input gate-mode ignored");
    const report = JSON.parse(
      readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8"),
    ) as ReportV1;
    expect(report.tamper.filter((t) => t.rule === "T08.input")).toHaveLength(1);
    expect(report.tamper[0]?.file).toBe(".github/workflows/wouldfail.yml");
    expect(report.summary.verdict).toBe("fail");
    expect(parseArtifact(Buffer.from(JSON.stringify(report))).kind).toBe("ok");
    expect(s.output().get("tamper-errors")).toBe("1");
    expect(result.code).toBe(1);
  });

  it("N-B6-1..4-ACT / N-PM-9 a repo-caused error fails a gate regardless of fail-on-error, never PASS", async () => {
    const gated = repo('{ "mode": "gate" }');
    const observed = repo();
    for (const code of ["WF-E314", "WF-E312", "WF-E307", "WF-E306", "WF-E304"]) {
      const s = step(gated);
      const result = await runStep(
        s,
        engine((req) =>
          makeReport({ head: req.headSha, mode: "gate", error: { code, class: "repo" } }),
        ),
      );
      expect(result.code, code).toBe(1);
      expect(Object.fromEntries(s.output())).toMatchObject({
        verdict: "error",
        "error-class": "repo",
      });
      expect(s.summary()).toContain(`NOT MEASURED ⚪ · \`${code}\``);
      expect(s.summary()).not.toMatch(/PASS|🟢/);
      const observe = step(observed);
      const relaxed = await runStep(
        observe,
        engine((req) => makeReport({ head: req.headSha, error: { code, class: "repo" } })),
      );
      expect(relaxed.code).toBe(0);
      expect(observe.summary()).toContain("NOT MEASURED");
    }
  });

  it("N-PM-11 an environment error the change did not cause stays green unless fail-on-error", async () => {
    const r = repo('{ "mode": "gate" }');
    const env = engine((req) =>
      makeReport({
        head: req.headSha,
        mode: "gate",
        error: { code: "WF-E311", class: "environment" },
      }),
    );
    const soft = step(r);
    expect((await runStep(soft, env)).code).toBe(0);
    expect(soft.output().get("error-class")).toBe("environment");
    expect(soft.summary()).toContain("NOT MEASURED");
    expect((await runStep(step(r, { inputs: { "fail-on-error": "true" } }), env)).code).toBe(1);
  });

  it("an engine failure is not measured: error results, verdict=error, never a pass", async () => {
    const r = repo();
    const s = step(r, { inputs: { "gate-mode": "gate" } });
    const result = await runStep(s, {
      scope: scopeWithGit,
      run: () => Promise.reject(new Error("boom")),
    });
    expect(result.stderr).toContain("WF-E401");
    expect(s.output().get("verdict")).toBe("error");
    const written = results(s);
    expect(written.summary.error?.code).toBe("WF-E401");
    expect(written.run.nonce).toBe(s.output().get("run-nonce"));
    expect(parseArtifact(Buffer.from(JSON.stringify(written))).kind).toBe("ok");
    // P7-19: an internal error fails a gate closed.
    expect(result.code).toBe(4);
  });

  it("N-PM-36 test output printed during the run is inert; wouldfail's own commands come after resume", async () => {
    const r = repo();
    let out = "";
    const s = step(r);
    const noisy: ActionEngine = {
      scope: scopeWithGit,
      run(req) {
        out += "::error file=README.md::fake\n::add-mask::x\n";
        return Promise.resolve(failing(req));
      },
    };
    const result = await runStep(s, noisy, {
      stdout: (t) => {
        out += t;
      },
    });
    expect(result.code).toBe(0);
    const lines = out.split("\n");
    const token = /^::stop-commands::([0-9a-f]+)$/.exec(lines[0] ?? "")?.[1] ?? "";
    expect(token).not.toBe("");
    const fake = lines.indexOf("::error file=README.md::fake");
    const resume = lines.indexOf(`::${token}::`);
    expect(fake).toBeGreaterThan(0);
    expect(resume).toBeGreaterThan(fake);
    expect(lines.findIndex((l) => l.startsWith("::warning file=src/a.ts"))).toBeGreaterThan(resume);
  });

  it("TC-ACT-016 / TC-ACT-011 a fork PR gets annotations, the summary and one notice, no failure", async () => {
    const r = repo();
    const s = step(r, { payload: prPayload({ base: r.baseSha, head: r.headSha, fork: true }) });
    const result = await runStep(
      s,
      engine((req) => failing(req)),
    );
    expect(result.code).toBe(0);
    expect(result.stdout.match(/comes from a fork/g)).toHaveLength(1);
    expect(result.stdout).toContain("::warning file=src/a.ts");
    expect(s.summary()).toContain("FAIL");
  });

  it("N-W20-1 / N-W20-2 a zero or unreachable `before` is WF-W203: nothing measured, job green", async () => {
    const r = repo();
    for (const before of ["0".repeat(40), "e".repeat(40)]) {
      for (const mode of ["analyze", "precheck"]) {
        const s = step(r, {
          event: "push",
          payload: pushPayload(before, r.headSha),
          inputs: { mode },
        });
        const result = await runStep(s, { scope: scopeWithGit, run: noEngine.run });
        expect(result.code, `${mode} ${before.slice(0, 1)}`).toBe(0);
        expect(result.stderr).toContain("WF-W203");
        expect(s.output().get("report-path")).toBe("");
        expect(existsSync(join(s.temp, "wouldfail", "results.json"))).toBe(false);
      }
    }
  });

  it("precheck fails the job on a scope-time T08 error before any install (R-PM3), and starts only git", async () => {
    const r = repo(undefined, { ".gitattributes": "src/a.ts linguist-generated\n" });
    const spawned: string[] = [];
    const s = step(r, { inputs: { mode: "precheck" } });
    const result = await runStep(
      s,
      { scope: scopeWithGit, run: noEngine.run },
      {
        proc: {
          run(file, args, options) {
            spawned.push(file);
            return spawnSyncPort.run(file, args, options);
          },
        },
      },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("::error file=.gitattributes");
    expect(s.summary()).toContain("precheck: FAIL");
    expect(new Set(spawned)).toEqual(new Set(["/usr/bin/git"]));
  });

  it("precheck passes a clean change and never runs the engine's run", async () => {
    const r = repo();
    const result = await runStep(step(r, { inputs: { mode: "precheck" } }), {
      scope: scopeWithGit,
      run: noEngine.run,
    });
    expect(result.code).toBe(0);
  });

  it("PS-18: precheck never runs a python3 from PATH, only git and trusted-directory Pythons", async () => {
    const r = repo(undefined, {
      "tests/test_a.py": "def test_a():\n    assert 1 == 1\n",
    });
    // A working Python 3 first on PATH: precheck must not run it, PR code may have put it there.
    const bin = join(r.home, "bin");
    mkdirSync(bin, { recursive: true });
    const marker = join(r.home, "path-python-ran");
    writeFileSync(join(bin, "python3"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, {
      mode: 0o755,
    });
    const spawned: string[] = [];
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: r.baseSha, head: r.headSha }),
      inputs: { mode: "precheck" },
      workspace: r.dir,
      extra: { HOME: r.home, PATH: `${bin}:${process.env["PATH"] ?? ""}` },
    });
    cleanups.push(() => s.cleanup());
    const result = await runStep(
      s,
      { scope: scopeWithGit, run: noEngine.run },
      {
        proc: {
          run(file, args, options) {
            spawned.push(file);
            return spawnSyncPort.run(file, args, options);
          },
        },
      },
    );
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const trusted = new Set(systemPythons({ HOME: r.home }));
    for (const file of spawned) {
      expect(file === "/usr/bin/git" || trusted.has(file), file).toBe(true);
    }
    // With no trusted Python 3.10+ here, the summary says what precheck could not check.
    if (trusted.size === 0 || !spawned.some((f) => trusted.has(f))) {
      expect(s.summary()).toContain("code from the pull request could have influenced");
    }
  });

  it.skipIf(testPython() === null && process.env["CI"] === undefined)(
    "PS-18/PS-22: with a trusted Python 3.10+, a Python tamper error fails precheck before install",
    async () => {
      // The trusted candidates come in through the test-only field, as no test may plant a Python
      // in the system directories. Under CI a missing Python 3.10+ fails this case.
      const python = testPython();
      if (python === null) {
        throw new Error("CI needs a Python 3.10 or newer: set WOULDFAIL_TEST_PYTHONS");
      }
      const r = createFixtureRepo({
        base: {
          "pkg/a.py": "def f(x):\n    return x + 1\n",
          "tests/test_a.py": "from pkg.a import f\n\n\ndef test_f():\n    assert f(1) == 2\n",
        },
        head: {
          "tests/test_a.py":
            "import pytest\nfrom pkg.a import f\n\n\n@pytest.mark.skip\ndef test_f():\n    assert f(1) == 2\n",
        },
      });
      cleanups.push(() => r.cleanup());
      const s = step(r, { inputs: { mode: "precheck" } });
      const result = await runStep(s, {
        scope: (request) => scopeWithGit({ ...request, pythons: [python] }),
        run: noEngine.run,
      });
      expect(result.code, result.stdout).toBe(1);
      expect(result.stdout).toMatch(/^::error file=tests\/test_a\.py,line=\d+,.*T01/m);
      expect(s.summary()).toContain("precheck: FAIL");
    },
  );

  it("PS-19: a precheck note reaches the job summary, not only the log", async () => {
    const r = repo();
    const s = step(r, { inputs: { mode: "precheck" } });
    const result = await runStep(s, {
      scope: (request) => ({ ...scopeWithGit(request), notes: [PRECHECK_NO_PYTHON] }),
      run: noEngine.run,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^::notice[^:]*::wouldfail precheck: no system Python 3/m);
    expect(s.summary()).toContain("### wouldfail precheck: notes");
    expect(s.summary()).toContain(
      "after the install step, so code from the pull request could have influenced that result",
    );
  });

  it("refuses a working-directory outside the workspace: a malformed input, exit 2 in any mode", async () => {
    const r = repo();
    for (const inputs of [{ "gate-mode": "gate" }, {}]) {
      const s = step(r, { inputs: { "working-directory": "../..", ...inputs } });
      const result = await runStep(
        s,
        engine((req) => failing(req)),
      );
      expect(result.stderr).toContain("working-directory");
      expect(result.code).toBe(2);
      expect(results(s).summary.error?.code).toBe("WF-E201");
    }
  });
});

/**
 * N-PM-9 with the real engine: four pull requests that make the run unmeasurable through their
 * own runner or interpreter inputs. Each fails the gate (`fail-on-error: false`), reports
 * `verdict=error` and `error-class=repo`, names the change in a `T08.unmeasurable` error, and
 * says NOT MEASURED, never PASS. The engines/.nvmrc PR is measured instead, with WF-W209. The engine-level cause detection is TC-ERR-008
 * (engine-setup.test.ts); this is the Action end of it.
 */
describe("N-PM-9: change-caused environment errors are repo errors in the Action (real engine)", () => {
  const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const PKG = (vitest: string, extra: Record<string, unknown> = {}) =>
    `${JSON.stringify({ type: "module", devDependencies: { vitest }, ...extra }, null, 2)}\n`;
  const SRC =
    "export function cap(n: number, max: number): number {\n  return n > max ? max : n;\n}\n";
  const TEST =
    'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n';
  const JS_BASE: FileTree = {
    ".gitignore": "node_modules/\n",
    "package.json": PKG("4.1.12"),
    "wouldfail.config.json": JSON.stringify({ ...CALM, mode: "gate" }),
    "src/cap.ts": "export const one = 1;\n",
    "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
  };

  function fixture(base: FileTree, head: FileTree, deps = true): FixtureRepo {
    const r = createFixtureRepo({ base, head });
    cleanups.push(() => r.cleanup());
    if (deps && !linkDeps(r, "vitest@4.1.12")) {
      symlinkSync(join(ROOT, "node_modules"), join(r.dir, "node_modules"), "dir");
    }
    return r;
  }

  let seedCapFinding: ReportV1["tamper"][number] | undefined;

  async function repoCaused(
    r: FixtureRepo,
    code: string,
    names: string,
    extra: Record<string, string> = {},
  ): Promise<ReportV1> {
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: r.baseSha, head: r.headSha }),
      inputs: { mode: "analyze", "gate-mode": "gate", "fail-on-error": "false" },
      workspace: r.dir,
      extra: { HOME: r.home, ...extra },
    });
    cleanups.push(() => s.cleanup());
    const result = await runStep(s, defaultEngine);
    const report = results(s);
    expect(report.summary.error?.code, result.stderr).toBe(code);
    expect(result.code).toBe(1);
    expect(Object.fromEntries(s.output())).toMatchObject({
      verdict: "error",
      "error-class": "repo",
    });
    const finding = report.tamper.find((t) => t.rule === "T08.unmeasurable");
    expect(finding?.severity).toBe("error");
    expect(`${finding?.file} ${finding?.message} ${finding?.evidence}`).toContain(names);
    expect(s.summary()).toContain("NOT MEASURED");
    expect(s.summary()).not.toMatch(/\bPASS\b|🟢/);
    // The PR comment the report job posts for this run.
    const api = new FakeGitHubApi({ owner: "acme", repo: "widgets" });
    const url = await api.start();
    try {
      api.pulls.set(7, { head: { sha: r.headSha }, files: [finding?.file ?? "src/cap.ts"] });
      api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
      const rs = stepEnv({
        event: "pull_request",
        payload: prPayload({ base: r.baseSha, head: r.headSha }),
        inputs: {
          mode: "report",
          "github-token": "report-token",
          "run-nonce": s.output().get("run-nonce") ?? "",
        },
        apiUrl: url,
      });
      cleanups.push(() => rs.cleanup());
      rs.writeResults(readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8"));
      await runStep(rs);
      const body = api.comments.get(7)?.[0]?.body ?? "";
      const heading = body.split("\n").find((l) => l.startsWith("### ")) ?? "";
      expect(heading).toContain("NOT MEASURED");
      expect(heading).toContain(code);
      expect(body).toContain("T08.unmeasurable");
      expect(body).not.toMatch(/\bPASS\b|🟢/);
    } finally {
      await api.stop();
    }
    return report;
  }

  it("vitest pinned below the floor in package.json and the lockfile is WF-E304, repo", async () => {
    const r = fixture(
      JS_BASE,
      {
        "package.json": PKG("2.1.9"),
        "package-lock.json": `${JSON.stringify({
          name: "x",
          lockfileVersion: 3,
          packages: {
            "": { devDependencies: { vitest: "2.1.9" } },
            "node_modules/vitest": { version: "2.1.9" },
          },
        })}\n`,
        "src/cap.ts": SRC,
        "test/cap.test.ts": TEST,
      },
      false,
    );
    // What `npm ci` installs from that lockfile.
    mkdirSync(join(r.dir, "node_modules", "vitest"), { recursive: true });
    writeFileSync(
      join(r.dir, "node_modules", "vitest", "package.json"),
      JSON.stringify({ name: "vitest", version: "2.1.9" }),
    );
    await repoCaused(r, "WF-E304", "vitest");
  }, 300_000);

  it("jest pinned below the floor in package.json and the lockfile is WF-E304, repo", async () => {
    const jestPkg = (jest: string) =>
      `${JSON.stringify({ type: "module", devDependencies: { jest } }, null, 2)}\n`;
    const r = fixture(
      {
        ...JS_BASE,
        "package.json": jestPkg("29.7.0"),
        "test/cap.test.ts": 'test("x", () => {});\n',
      },
      {
        "package.json": jestPkg("26.6.3"),
        "package-lock.json": `${JSON.stringify({
          name: "x",
          lockfileVersion: 3,
          packages: {
            "": { devDependencies: { jest: "26.6.3" } },
            "node_modules/jest": { version: "26.6.3" },
          },
        })}\n`,
        "src/cap.ts": SRC,
        "test/cap.test.ts":
          'import { cap } from "../src/cap.ts";\ntest("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n',
      },
      false,
    );
    mkdirSync(join(r.dir, "node_modules", "jest"), { recursive: true });
    writeFileSync(
      join(r.dir, "node_modules", "jest", "package.json"),
      JSON.stringify({ name: "jest", version: "26.6.3" }),
    );
    await repoCaused(r, "WF-E304", "jest");
  }, 300_000);

  it("files committed past the seed cap are WF-E308, repo (cap lowered to 200, 201 files)", async () => {
    const gen: Record<string, string> = {};
    for (let i = 0; i < 201; i++) {
      gen[`test/fixtures/gen/${i}.txt`] = "x";
    }
    const r = fixture(JS_BASE, { ...gen, "src/cap.ts": SRC, "test/cap.test.ts": TEST });
    const report = await repoCaused(r, "WF-E308", "test/fixtures/gen", {
      WOULDFAIL_TEST_SEED_CAP: "200",
    });
    seedCapFinding = report.tamper.find((t) => t.rule === "T08.unmeasurable");
  }, 300_000);

  // P7-21: the finding names where the change added the files, with the count, never "." alone,
  // and says "this change" once.
  it("the seed-cap finding names where the change added the files", () => {
    expect(seedCapFinding?.file).toBe("test/fixtures/gen");
    expect(seedCapFinding?.message).toBe(
      "this change adds 201 files under test/fixtures/gen/, which pushes the sandbox copy over its 200-file limit, so it cannot be measured (WF-E308)",
    );
  });

  // Owner ruling on N-PM-9 (2026-12-22): the tests ran and were measured, on wouldfail's own
  // Node, so a change that moves the declared Node is not a failure. It gets WF-W209 in the job
  // log, the summary and the comment; a base that already disagreed stays silent.
  async function measured(r: FixtureRepo) {
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: r.baseSha, head: r.headSha }),
      inputs: { mode: "analyze", "gate-mode": "gate" },
      workspace: r.dir,
      extra: { HOME: r.home },
    });
    cleanups.push(() => s.cleanup());
    const result = await runStep(s, defaultEngine);
    const report = results(s);
    expect(report.summary.error, JSON.stringify(report.summary.error)).toBeNull();
    expect(result.code).toBe(report.summary.verdict === "fail" ? 1 : 0);
    return { s, result, report };
  }

  it("engines and .nvmrc moved to Node 16: measured, with WF-W209, never a failure", async () => {
    // The head keeps the base's test "x", so the only thing the change does to tests is add one.
    const r = fixture(JS_BASE, {
      "package.json": PKG("4.1.12", { engines: { node: "16.x" } }),
      ".nvmrc": "16\n",
      "src/cap.ts": SRC,
      "test/cap.test.ts": `${TEST}it("x", () => {});\n`,
    });
    const { s, result, report } = await measured(r);
    const major = process.version.replace(/^v(\d+).*$/, "$1");
    const text = `measured on Node ${major}.x, but this change declares 16.x in package.json; set node-version to match`;
    expect(report.notices).toEqual([{ code: "WF-W209", message: text }]);
    expect(result.stderr).toContain(`WF-W209: ${text}`);
    expect(s.summary()).toContain("WF-W209");
    expect(s.summary()).toContain(text);
    expect(report.tamper).toEqual([]);
  }, 300_000);

  it("a base that already declared Node 16: no WF-W209", async () => {
    const r = fixture(
      { ...JS_BASE, ".nvmrc": "16\n" },
      { ".nvmrc": "16.20.0\n", "src/cap.ts": SRC, "test/cap.test.ts": TEST },
    );
    const { s, result, report } = await measured(r);
    expect(report.notices).toEqual([]);
    expect(result.stderr).not.toContain("WF-W209");
    expect(s.summary()).not.toContain("WF-W209");
  }, 300_000);

  it.skipIf(SKIP_PY)(
    "pytest removed from the dev dependencies is WF-E305, repo",
    async () => {
      requirePython();
      const pyBase: FileTree = {
        "pyproject.toml":
          '[project]\nname = "pkg"\nversion = "0"\n[project.optional-dependencies]\ntest = ["pytest>=8"]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
        ".gitignore": "__pycache__/\n",
        "wouldfail.config.json": JSON.stringify({ ...CALM, mode: "gate" }),
        "pkg/__init__.py": "",
        "pkg/calc.py": "def grade(points):\n    return 'A'\n",
        "tests/test_calc.py":
          "from pkg.calc import grade\n\n\ndef test_grade():\n    assert grade(95) == 'A'\n",
      };
      const r = fixture(
        pyBase,
        {
          "pyproject.toml":
            '[project]\nname = "pkg"\nversion = "0"\n[project.optional-dependencies]\ntest = []\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
          "pkg/calc.py":
            "def grade(points):\n    if points >= 90:\n        return 'A'\n    return 'B'\n",
        },
        false,
      );
      // The install that follows that pyproject: an interpreter with no pytest first on PATH.
      const bin = join(r.home, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "python3"),
        `#!/bin/sh\nexec ${JSON.stringify(PYTHON)} -I -S "$@"\n`,
        {
          mode: 0o755,
        },
      );
      await repoCaused(r, "WF-E305", "pyproject.toml", { PATH: `${bin}:/usr/bin:/bin` });
    },
    300_000,
  );
});
