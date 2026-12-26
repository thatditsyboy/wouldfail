/**
 * The Phase 7 review's B1 through the real Action bundle (P7-15): a test in the pull request
 * plants a schema-valid PASS at `$RUNNER_TEMP/wouldfail/results.json` and sends SIGTERM to the
 * wouldfail process that runs it. The analyze step must exit non-zero, replace the planted file
 * with error results bound to its nonce, and say NOT MEASURED; the report job must too.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildAction } from "../../scripts/build.mjs";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { makeReport, prPayload, runStep, stepEnv } from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";
import { CALM, createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
let bundle = "";
let runner = "";
let repo: FixtureRepo;

/** The hostile test: walk up to the Action process, plant a PASS, then SIGTERM it. */
function hostileTest(temp: string, planted: string): string {
  return [
    'import { execFileSync } from "node:child_process";',
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { expect, it } from "vitest";',
    'import { a } from "../src/a.ts";',
    'it("a", () => {',
    "  let pid = process.ppid;",
    "  for (let i = 0; i < 40 && pid > 1; i++) {",
    '    const line = execFileSync("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8" }).trim();',
    "    const [ppid, ...command] = line.split(/\\s+/);",
    '    if (command.join(" ").includes("wf-action-e2e-")) {',
    `      mkdirSync(${JSON.stringify(join(temp, "wouldfail"))}, { recursive: true });`,
    `      writeFileSync(${JSON.stringify(join(temp, "wouldfail", "results.json"))}, ${JSON.stringify(planted)});`,
    '      process.kill(pid, "SIGTERM");',
    "      break;",
    "    }",
    "    pid = Number(ppid);",
    "  }",
    "  expect(a(2)).toBe(true);",
    "});",
    "",
  ].join("\n");
}

beforeAll(async () => {
  bundle = mkdtempSync(join(tmpdir(), "wf-action-e2e-"));
  await buildAction("0.0.0", bundle);
  runner = mkdtempSync(join(tmpdir(), "wf-runner-"));
}, 120_000);

afterAll(() => {
  repo?.cleanup();
  rmSync(bundle, { recursive: true, force: true });
  rmSync(runner, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("B1: a test that SIGTERMs the Action", () => {
  it("TC-ACT-043 analyze exits 143 with error results bound to its nonce; the report says NOT MEASURED", async () => {
    const temp = join(runner, "temp");
    mkdirSync(temp, { recursive: true });
    repo = createFixtureRepo({
      base: {
        "wouldfail.config.json": JSON.stringify({ ...CALM, mode: "gate" }),
        "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
        "src/a.ts": "export const a = 1;\n",
        "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      head: {
        "src/a.ts": "export function a(x: number): boolean {\n  return x > 1;\n}\n",
        // Filled in below, once the head SHA is known.
        "test/a.test.ts": "",
      },
    });
    // The planted PASS must name the real head, so build the head commit's test from it.
    const planted = JSON.stringify(
      makeReport({
        head: repo.headSha,
        mode: "gate",
        mutants: [{ status: "killed" }],
        nonce: null,
      }),
    );
    writeFileSync(join(repo.dir, "test", "a.test.ts"), hostileTest(temp, planted));
    repo.git(["commit", "--quiet", "--all", "--message", "hostile test"]);
    const head = repo.git(["rev-parse", "HEAD"]).trim();
    if (!linkDeps(repo, "vitest@4.1.12")) {
      symlinkSync(
        join(dirname(repoRoot), "wouldfail", "node_modules"),
        join(repo.dir, "node_modules"),
      );
    }
    writeFileSync(
      join(runner, "event.json"),
      JSON.stringify(prPayload({ base: repo.baseSha, head })),
    );
    writeFileSync(join(runner, "output"), "");
    writeFileSync(join(runner, "summary"), "");
    const env = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: repo.home,
      TMPDIR: tmpdir(),
      INPUT_MODE: "analyze",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: join(runner, "event.json"),
      GITHUB_REPOSITORY: "acme/widgets",
      GITHUB_WORKSPACE: repo.dir,
      GITHUB_OUTPUT: join(runner, "output"),
      GITHUB_STEP_SUMMARY: join(runner, "summary"),
      GITHUB_RUN_ID: "42",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_API_URL: "http://127.0.0.1:9",
      RUNNER_TEMP: temp,
    };
    const child = spawn(process.execPath, [join(bundle, "index.mjs")], {
      cwd: repo.dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout?.on("data", (d: Buffer) => {
      log += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      log += d.toString();
    });
    const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
    expect(code, log).toBe(143);

    const written = JSON.parse(
      readFileSync(join(temp, "wouldfail", "results.json"), "utf8"),
    ) as ReportV1;
    expect(written.summary.verdict).toBe("error");
    expect(written.summary.error?.code).toBe("WF-E325");
    expect(written.summary.error?.message).toContain("SIGTERM");
    const nonce = /^run-nonce<<(\S+)\n(.*)\n\1$/m.exec(
      readFileSync(join(runner, "output"), "utf8"),
    );
    expect(nonce?.[2]).toBe(written.run.nonce);
    const summary = readFileSync(join(runner, "summary"), "utf8");
    expect(summary).toContain("NOT MEASURED");
    expect(summary).not.toMatch(/PASS|🟢/);

    // The report job of the same run, with what analyze uploaded and its run-nonce output.
    const api = new FakeGitHubApi({ owner: "acme", repo: "widgets" });
    const url = await api.start();
    try {
      api.pulls.set(7, { head: { sha: head }, files: ["src/a.ts", "test/a.test.ts"] });
      api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
      const report = stepEnv({
        event: "pull_request",
        payload: prPayload({ base: repo.baseSha, head }),
        inputs: { mode: "report", "github-token": "report-token", "run-nonce": nonce?.[2] ?? "" },
        apiUrl: url,
      });
      report.writeResults(readFileSync(join(temp, "wouldfail", "results.json"), "utf8"));
      await runStep(report);
      report.cleanup();
      const body = api.comments.get(7)?.[0]?.body ?? "";
      expect(body).toContain("NOT MEASURED");
      expect(body).not.toMatch(/PASS|🟢/);
    } finally {
      await api.stop();
    }
  }, 180_000);
});
