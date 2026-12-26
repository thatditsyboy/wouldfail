/**
 * TC-SEC-051 for test IDs (QA, 2026-12-22): a parametrised test whose title carries a secret
 * fails on the unmodified code, so its ID reaches `summary.error.failingTests`, the job log, the
 * job summary and the PR comment. Every TC-SEC-051 kind (token formats, a PEM key, a JWT, the
 * literal value of a denied parent env var) must be redacted in all of them, through the real
 * engine: vitest `it.each` titles, and pytest `parametrize` IDs.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { prPayload, runStep, type StepEnv, stepEnv } from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";
import {
  CALM,
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { hookRepo, stateDirOf, stop } from "../harness/hook.ts";
import { PYTHON } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

/** Under CI a missing pytest interpreter is a failure, never a skip (QA, C13). */
const SKIP_PY = PYTHON === undefined && process.env["CI"] === undefined;
function requirePython(): void {
  if (PYTHON === undefined) {
    throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
  }
}

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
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

/** The literal value of a parent env var the allowlist drops. */
const DENIED_VALUE = "hunter2-deploy-value-73";
/** One secret per TC-SEC-051 kind; the part after the prefix is what must never appear. */
const SECRETS: Readonly<Record<string, string>> = {
  ghp: `ghp_${"Q".repeat(36)}`,
  github_pat: `github_pat_${"R".repeat(30)}`,
  npm: `npm_${"S".repeat(36)}`,
  "sk-ant": `sk-ant-${"T".repeat(30)}`,
  AKIA: "AKIAUVWXYZ2345678901",
  xoxb: `xoxb-${"7".repeat(12)}-abcdefghij`,
  jwt: `eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(16)}`,
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIBpemsecretbody\n-----END RSA PRIVATE KEY-----",
  env: DENIED_VALUE,
};
/** What must not appear anywhere: the secret's distinctive body. */
const LEAKS = [
  "Q".repeat(20),
  "R".repeat(20),
  "S".repeat(20),
  "T".repeat(20),
  "UVWXYZ2345678901",
  "7".repeat(12),
  "a".repeat(12),
  "MIIBpemsecretbody",
  DENIED_VALUE,
];

function analyze(repo: FixtureRepo): StepEnv {
  const s = stepEnv({
    event: "pull_request",
    payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
    inputs: { mode: "analyze", "gate-mode": "gate" },
    workspace: repo.dir,
    extra: { HOME: repo.home, DEPLOY_VALUE_FOR_TESTS: DENIED_VALUE },
  });
  cleanups.push(() => s.cleanup());
  return s;
}

async function everyOutput(repo: FixtureRepo, s: StepEnv): Promise<Record<string, string>> {
  const step = await runStep(s, defaultEngine);
  const results = readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8");
  const report = JSON.parse(results) as ReportV1;
  expect(report.summary.error?.code, step.stderr).toBe("WF-E306");
  expect(report.summary.error?.failingTestCount).toBeGreaterThanOrEqual(5);
  api.pulls.set(7, { head: { sha: repo.headSha }, files: ["src/cap.ts", "test/cap.test.ts"] });
  api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
  const r = stepEnv({
    event: "pull_request",
    payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
    inputs: {
      mode: "report",
      "github-token": "report-token",
      "run-nonce": s.output().get("run-nonce") ?? "",
    },
    apiUrl: url,
  });
  cleanups.push(() => r.cleanup());
  r.writeResults(results);
  await runStep(r);
  return {
    "results.json": results,
    "job log": `${step.stdout}${step.stderr}`,
    "job summary": s.summary(),
    "PR comment": api.comments.get(7)?.[0]?.body ?? "",
  };
}

/** Kind -> occurrences, per output. Every count must be 0; the table is printed on request. */
function expectNoLeak(outputs: Record<string, string>, redactedIn: readonly string[] = []): void {
  const kinds = Object.keys(SECRETS);
  const counts: Record<string, Record<string, number>> = {};
  for (const [where, text] of Object.entries(outputs)) {
    counts[where] = Object.fromEntries(
      kinds.map((kind, i) => [kind, text.split(LEAKS[i] ?? "\u0000").length - 1]),
    );
  }
  const table = process.env["WOULDFAIL_TEST_LEAK_TABLE"];
  if (table !== undefined && table.startsWith("/")) {
    appendFileSync(
      table,
      `${JSON.stringify({ test: expect.getState().currentTestName, counts })}\n`,
    );
  }
  const zero = Object.fromEntries(
    Object.keys(outputs).map((where) => [where, Object.fromEntries(kinds.map((k) => [k, 0]))]),
  );
  expect(counts).toEqual(zero);
  // Positive control: the IDs did reach these outputs, redacted, so the zeros mean something.
  for (const where of redactedIn) {
    expect(outputs[where], where).toContain("[redacted]");
  }
}

const VITEST_BASE: FileTree = {
  "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
  "wouldfail.config.json": JSON.stringify(CALM),
  "src/cap.ts": "export const one = 1;\n",
  "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
};
const VITEST_HEAD: FileTree = {
  "src/cap.ts":
    "export function cap(n: number, max: number): number {\n  return n > max ? max : n;\n}\n",
  "test/cap.test.ts": `import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit.each(${JSON.stringify(Object.values(SECRETS))})("login %s", () => {\n  expect(cap(5, 3)).toBe(-1);\n});\n`,
};

function withDeps(repo: FixtureRepo): FixtureRepo {
  cleanups.push(() => repo.cleanup());
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

/** Every file under a directory, as text (the hook's on-disk state). */
function filesUnder(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) {
    return out;
  }
  for (const name of readdirSync(dir, { recursive: true }).map(String)) {
    try {
      out[`${dir}/${name}`] = readFileSync(join(dir, name), "utf8");
    } catch {
      // A directory.
    }
  }
  return out;
}

describe("TC-SEC-051: secrets in failing test IDs are redacted in every output", () => {
  it("vitest it.each titles: results.json, job log, summary, comment", async () => {
    const repo = withDeps(createFixtureRepo({ base: VITEST_BASE, head: VITEST_HEAD }));
    expectNoLeak(await everyOutput(repo, analyze(repo)), ["results.json", "job log"]);
  }, 600_000);

  it("vitest it.each titles: the terminal, --format json and the --debug log", async () => {
    const repo = withDeps(createFixtureRepo({ base: VITEST_BASE, head: VITEST_HEAD }));
    const env = {
      PATH: process.env["PATH"],
      HOME: repo.home,
      DEPLOY_VALUE_FOR_TESTS: DENIED_VALUE,
    };
    const json = await runAsync(["main...feature", "--format", "json", "--debug"], repo.dir, env);
    expect((JSON.parse(json.stdout) as ReportV1).summary.error?.code).toBe("WF-E306");
    const pretty = await runAsync(["main...feature", "--verbose"], repo.dir, env);
    // FR-54 / TC-REP-015: every CLI run writes the last report under the git dir.
    const last = join(repo.dir, ".git", "wouldfail", "last-report.json");
    expect(existsSync(last), last).toBe(true);
    expectNoLeak(
      {
        "--format json": json.stdout,
        "--debug log": json.stderr,
        terminal: `${pretty.stdout}${pretty.stderr}`,
        "last-report.json": readFileSync(last, "utf8"),
      },
      ["--format json"],
    );
  }, 600_000);

  it("vitest it.each titles: the hook's answer, last-report.json and hook state", async () => {
    const repo = withDeps(hookRepo({ base: VITEST_BASE, head: VITEST_HEAD }));
    const result = await stop(repo, {
      env: { PATH: process.env["PATH"], HOME: repo.home, DEPLOY_VALUE_FOR_TESTS: DENIED_VALUE },
    });
    const state = filesUnder(stateDirOf(repo));
    expect(Object.keys(state).some((p) => p.endsWith("last-report.json"))).toBe(true);
    expectNoLeak({ "hook stdout": result.stdout, "hook stderr": result.stderr, ...state });
  }, 600_000);

  it.skipIf(SKIP_PY)(
    "pytest parametrize IDs",
    async () => {
      requirePython();
      const ids = Object.values(SECRETS).map((v) => v.replaceAll("\n", " "));
      const repo = createFixtureRepo({
        base: {
          "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
          ".gitignore": "__pycache__/\n",
          "wouldfail.config.json": JSON.stringify(CALM),
          "pkg/__init__.py": "",
          "pkg/calc.py": "def grade(points):\n    return 'A'\n",
          "tests/test_calc.py": "def test_x():\n    assert True\n",
        },
        head: {
          "pkg/calc.py":
            "def grade(points):\n    if points >= 90:\n        return 'A'\n    return 'B'\n",
          "tests/test_calc.py": `import pytest\nfrom pkg.calc import grade\n\n\n@pytest.mark.parametrize("token", ${JSON.stringify(ids)}, ids=${JSON.stringify(ids)})\ndef test_login(token):\n    assert grade(95) == 'B'\n`,
        },
      });
      cleanups.push(() => repo.cleanup());
      const s = stepEnv({
        event: "pull_request",
        payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
        inputs: { mode: "analyze", "gate-mode": "gate" },
        workspace: repo.dir,
        extra: {
          HOME: repo.home,
          DEPLOY_VALUE_FOR_TESTS: DENIED_VALUE,
          PATH: `${dirname(PYTHON ?? "/usr/bin/python3")}:/usr/bin:/bin`,
        },
      });
      cleanups.push(() => s.cleanup());
      expectNoLeak(await everyOutput(repo, s), ["results.json", "job log"]);
    },
    600_000,
  );
});
