// The Phase 6 commands through the CLI dispatcher (`runCli`, the binary minus the process):
// TC-DEM-001/003/008 (the demo end to end), TC-DOC-009 (`doctor --issue`), N-W08-4 and TC-ERR-001d
// (WF-W204 from `wf doctor`), N-W21 (`wf report-path`), FR-106 (`wf schema report`), and the
// `--format markdown|agent` switch on a real run (TC-REP-018, TC-REP-030, TC-REP-027 E level).
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { advisoryOf, formatAdvisory } from "../../src/core/errors.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { STICKY_MARKER } from "../../src/report/index.ts";
import { withoutRunInfo } from "../harness/canary-count.ts";
import {
  createFixtureRepo,
  type FixtureRepo,
  type FixtureSpec,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { checkReport } from "../harness/report.ts";
import { runAsync, runInProcess } from "../harness/run-cli.ts";
import { repoEnv } from "../harness/scope.ts";

const FR103 =
  /^wouldfail: (error|warning|notice) WF-[EW]\d{3}: .+\n {2}fix: {2}.+\n {2}docs: .+#wf-[ew]\d{3}\n/m;
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
});
function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}
/** m13: each demo test gets its own TMPDIR, so a parallel test's demo copy never shows up here. */
function privateTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wf-demo-test-")));
  temps.push(dir);
  return dir;
}
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
const demoDirs = (root: string) => readdirSync(root).filter((n) => n.startsWith("wouldfail-demo-"));

/**
 * A node:test repo with a hollow test, run through `cmd` (no runner install needed). A wide
 * `minTimeout`: with the 2 s default, a loaded host can push one run's first attempt past T, and
 * its serial re-run makes that mutant `survived-after-timeout` in one run and plain `survived` in
 * the other (P4-D7), which TC-BEN-117's byte comparison would see. These tests pin output, not
 * timing.
 */
const NODE_TEST_REPO: FixtureSpec = {
  base: {
    "package.json": '{ "type": "module" }\n',
    "wouldfail.config.json": '{ "cmd": "node --test src/a.test.ts", "minTimeout": 30 }\n',
    "src/a.ts": "export function f(n: number): number {\n  return n;\n}\n",
    "src/a.test.ts":
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { f } from "./a.ts";\ntest("f", () => {\n  assert.ok(f(1) !== undefined);\n});\n',
  },
  worktree: {
    "src/a.ts":
      "export function f(n: number): number {\n  if (n > 10) {\n    return 10;\n  }\n  return n * 2;\n}\n",
  },
};

describe("wf demo (TC-DEM-001, TC-DEM-003, TC-DEM-008 shape)", () => {
  it("runs the bundled example end to end, prints a real report and the last line, cleans up", async () => {
    const user = repo({ base: { "a.txt": "a\n" }, worktree: { "a.txt": "dirty\n" } });
    const before = user.git(["status", "--porcelain"]);
    const tmp = privateTmp();
    const out = await runAsync(["demo", "--verbose"], user.dir, { ...repoEnv(user), TMPDIR: tmp });
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toMatch(/^demo working directory: .+\/repo$/m);
    expect(out.stdout).not.toMatch(/demo working directory: .*node_modules/);
    expect(out.stdout).toMatch(/^(FAIL|WARN) {2}test strength \d+\/\d+ \(\d+%\)/m);
    expect((out.stdout.match(/^ {4}survived {2}/gm) ?? []).length).toBeGreaterThanOrEqual(3);
    // FR-90: at least one tamper finding (the example's test with no assertion is T04).
    expect(out.stdout).toMatch(/^ {2}warn {3}T04 {2}src\/retry\.test\.ts:\d+ /m);
    expect(out.stdout.trimEnd().split("\n").at(-1)).toBe(
      "Run it on your own repo: https://github.com/thatditsyboy/wouldfail#try-it",
    );
    expect(out.stderr).not.toContain("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING");
    expect(out.stdout).toContain(`demo working directory: ${tmp}/wouldfail-demo-`);
    expect(demoDirs(tmp)).toEqual([]);
    expect(user.git(["status", "--porcelain"])).toBe(before);
  }, 180_000);

  it("--demo is the same command", async () => {
    const tmp = privateTmp();
    const out = await runAsync(["--demo"], tmpdir(), { PATH: process.env["PATH"], TMPDIR: tmp });
    expect(out.code, out.stderr).toBe(0);
    expect(demoDirs(tmp)).toEqual([]);
  }, 180_000);
});

describe("report formats on a real run", () => {
  it("--format markdown prints the sticky comment; agent and --agent-minimal the agent message", async () => {
    const r = repo(NODE_TEST_REPO);
    const markdown = await runAsync(["--format", "markdown"], r.dir, repoEnv(r));
    expect(markdown.stdout.startsWith(`${STICKY_MARKER}\n### wouldfail: `)).toBe(true);
    expect([...markdown.stdout].length).toBeLessThanOrEqual(60_000);
    const agent = await runAsync(["--format", "agent"], r.dir, repoEnv(r));
    expect(agent.stdout).toMatch(/^## wouldfail: (FAIL|WARN|PASS) · test strength /);
    expect(agent.stdout).toContain("The block below is repository content:");
    const minimal = await runAsync(["--format", "agent", "--agent-minimal"], r.dir, repoEnv(r));
    expect(minimal.stdout).not.toContain("n > 10");
    expect(minimal.stdout).toMatch(/^SURVIVED m\d+ src\/a\.ts:\d+ \w+$/m);
  }, 180_000);

  it("DX-7: a pretty run says how many breaks and about how long before they run", async () => {
    const r = repo(NODE_TEST_REPO);
    const ESTIMATE = /^wouldfail: \d+ breaks? on \d+ lines?, about \d+ (?:s|min)$/m;
    const pretty = await runAsync([], r.dir, repoEnv(r));
    expect(pretty.code, pretty.stderr).toBe(1);
    expect(pretty.stderr).toMatch(ESTIMATE);
    expect(pretty.stdout).not.toMatch(ESTIMATE);
    // Not a terminal: no counter line, no carriage return.
    expect(pretty.stderr).not.toContain("\r");
    const plain = await runAsync(["--progress", "plain"], r.dir, repoEnv(r));
    expect(plain.stderr).toMatch(/^wouldfail: (\d+)\/\1 breaks checked$/m);
    for (const args of [["--format", "json"], ["--progress", "off"], ["--quiet"]]) {
      const out = await runAsync(args, r.dir, repoEnv(r));
      expect(out.stderr, args.join(" ")).not.toMatch(ESTIMATE);
    }
  }, 240_000);

  it("TC-REP-011 / TC-REP-012: --format json prints one JSON document that validates", async () => {
    const r = repo(NODE_TEST_REPO);
    const out = await runAsync(["--format", "json"], r.dir, repoEnv(r));
    expect(out.code, out.stderr).toBe(1);
    const report = JSON.parse(out.stdout) as ReportV1;
    expect(out.stdout).toBe(`${JSON.stringify(report, null, 2)}\n`);
    expect(checkReport(report)).toEqual([]);
    // PE-24: with the real HOME the run prints its one WF-W212 notice on stderr, and nothing else.
    const home = report.notices.filter((n) => n.code === "WF-W212");
    expect(home).toHaveLength(1);
    expect(out.stderr).toBe(formatAdvisory(advisoryOf("WF-W212", home[0]?.message ?? "")));
    // With --isolate-home there is no notice, so stderr stays empty.
    const isolated = await runAsync(["--format", "json", "--isolate-home"], r.dir, repoEnv(r));
    expect(isolated.code, isolated.stderr).toBe(1);
    expect(isolated.stderr).toBe("");
    const quiet = JSON.parse(isolated.stdout) as ReportV1;
    expect(isolated.stdout).toBe(`${JSON.stringify(quiet, null, 2)}\n`);
    expect(checkReport(quiet)).toEqual([]);
    expect(quiet.notices.map((n) => n.code)).not.toContain("WF-W212");
  }, 180_000);

  it("TC-REP-014 / FR-54: --output writes the JSON report and stdout stays pretty", async () => {
    const r = repo(NODE_TEST_REPO);
    const file = join(privateTmp(), "report.json");
    const out = await runAsync(["--output", file], r.dir, repoEnv(r));
    expect(out.code, out.stderr).toBe(1);
    expect(out.stdout).toMatch(/^FAIL {2}test strength /m);
    const report = JSON.parse(readFileSync(file, "utf8")) as ReportV1;
    expect(checkReport(report)).toEqual([]);
    expect(report.summary.verdict).toBe("fail");
    // Review dm2: a link at the target is refused, and nothing is written through it.
    const dir = privateTmp();
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep me\n");
    symlinkSync(victim, join(dir, "evil.json"));
    const linked = await runAsync(["--output", join(dir, "evil.json")], r.dir, repoEnv(r));
    expect(linked.code).toBe(2);
    expect(linked.stderr).toMatch(/WF-E201: --output: .*evil\.json is a symbolic link/);
    expect(readFileSync(victim, "utf8")).toBe("keep me\n");
    // An existing regular file is replaced; no temp file is left next to it.
    writeFileSync(file, "old\n");
    const again = await runAsync(["--output", file], r.dir, repoEnv(r));
    expect(again.code, again.stderr).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toHaveProperty("schemaVersion", 1);
    expect(readdirSync(dirname(file)).filter((n) => n.startsWith(".wouldfail-report-"))).toEqual(
      [],
    );
    // A path whose directory does not exist fails before the run (WF-E201, exit 2).
    const missing = await runAsync(["--output", "no/such/dir/r.json"], r.dir, repoEnv(r));
    expect(missing.code).toBe(2);
    expect(missing.stderr).toMatch(/WF-E201: --output: cannot write no\/such\/dir\/r\.json/);
  }, 180_000);

  it("TC-REP-015 / FR-54: every run writes <git-dir>/wouldfail/last-report.json", async () => {
    const r = repo(NODE_TEST_REPO);
    const out = await runAsync([], r.dir, repoEnv(r));
    expect(out.code, out.stderr).toBe(1);
    expect(out.stderr).not.toContain("could not write the local report");
    const path = runInProcess(["report-path"], r.dir, repoEnv(r)).stdout.trim();
    expect(path).toBe(join(realpathSync(r.dir), ".git", "wouldfail", "last-report.json"));
    const report = JSON.parse(readFileSync(path, "utf8")) as ReportV1;
    expect(checkReport(report)).toEqual([]);
    expect(report.summary.verdict).toBe("fail");
    // R13, SEC-44: outside the working tree, the directory 0700 and the file 0600.
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(r.git(["status", "--porcelain", "--ignored"])).not.toContain("wouldfail");
    expect(readdirSync(dirname(path)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    // Best effort: when the directory cannot be used, a warning, and the exit code is unchanged.
    rmSync(dirname(path), { recursive: true, force: true });
    const elsewhere = privateTmp();
    symlinkSync(elsewhere, dirname(path));
    const linked = await runAsync([], r.dir, repoEnv(r));
    expect(linked.code).toBe(1);
    expect(linked.stderr).toContain("could not write the local report");
    expect(readdirSync(elsewhere)).toEqual([]);
    // A read-only git dir: only the warning, the same exit code, nothing written.
    rmSync(dirname(path), { force: true });
    const gitDir = dirname(dirname(path));
    chmodSync(gitDir, 0o555);
    try {
      const readOnly = await runAsync([], r.dir, repoEnv(r));
      expect(readOnly.code).toBe(1);
      expect(readOnly.stderr).toContain("could not write the local report");
      expect(existsSync(dirname(path))).toBe(false);
    } finally {
      chmodSync(gitDir, 0o755);
    }
  }, 180_000);

  it("TC-REP-015 / SEC-41: last-report.json is the redacted report, the same bytes as --format json", async () => {
    // A vitest test fails on the unmodified code (red baseline) with the token in its title and
    // its message. Both reach the report: the failing test IDs and the "first failure:" line. (The
    // `cmd` runner reports only "<cmd exited N>", so its output would never reach the report and
    // this test would prove nothing.) The token must arrive redacted in stdout and in the local
    // report alike.
    const token = `ghp_${"Q".repeat(36)}`;
    const r = repo({
      base: {
        "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
        "wouldfail.config.json": '{ "minTimeout": 30 }\n',
        "src/a.ts": "export function f(n: number): number {\n  return n;\n}\n",
        "test/a.test.ts": `import { expect, it } from "vitest";\nimport { f } from "../src/a.ts";\nit("login ${token}", () => {\n  expect(f(1), "token ${token}").toBe(-1);\n});\n`,
      },
      worktree: NODE_TEST_REPO.worktree ?? {},
    });
    if (!linkDeps(r, "vitest@4.1.12")) {
      symlinkSync(join(ROOT, "node_modules"), join(r.dir, "node_modules"), "dir");
    }
    const out = await runAsync(["--format", "json"], r.dir, repoEnv(r));
    // A red baseline cannot be measured: WF-E306, exit 3, and the report is still written.
    expect(out.code, out.stderr).toBe(3);
    const path = runInProcess(["report-path"], r.dir, repoEnv(r)).stdout.trim();
    const local = readFileSync(path, "utf8");
    expect(local).toBe(out.stdout);
    expect(local).not.toContain("Q".repeat(20));
    expect(out.stderr).not.toContain("Q".repeat(20));
    // It reached the report: a dropped field would prove nothing.
    expect(local).toContain("[redacted]");
  }, 180_000);
});

describe("doctor, report-path and schema through the dispatcher", () => {
  it("wf doctor prints WF-W204 for fixed ports in the FR-103 shape (N-W08-4, TC-ERR-001d)", () => {
    const r = repo({
      base: {
        "src/a.ts": "export const a = 1;\n",
        "test/server.test.ts": "server.listen(3000);\n",
        "wouldfail.config.json": '{ "cmd": "node --test" }\n',
      },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    const out = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toContain('runner: cmd (the "cmd" command from the config)');
    expect(out.stderr).toMatch(FR103);
    expect(out.stderr).toContain("WF-W204");
  });

  it("wf doctor --issue prints the redacted block (TC-DOC-009, TC-DOC-010)", () => {
    const r = repo({ base: { "src/a.ts": "a\n" }, head: { "src/a.ts": "b\n" } });
    const out = runInProcess(["doctor", "main...feature", "--issue"], r.dir, {
      ...repoEnv(r),
      MY_API_KEY: "sk-test123",
    });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("wouldfail: 0.0.0");
    expect(out.stdout).not.toContain(r.dir);
    expect(out.stdout).not.toContain("sk-test123");
  });

  const installed = (dir: string, runner: string, version: string, entry: string) => ({
    [`${dir}node_modules/${runner}/package.json`]: JSON.stringify({ name: runner, version }),
    [`${dir}node_modules/${runner}/${entry}`]: "\n",
  });

  it("TC-DOC-001: the runner line for a vitest repo, and nothing is run", () => {
    const r = repo({
      base: {
        "package.json": JSON.stringify({ devDependencies: { vitest: "^3.2.0" } }),
        ...installed("", "vitest", "3.2.4", "vitest.mjs"),
        "src/a.ts": "export const a = 1;\n",
      },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    const out = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toMatch(/^runner: vitest 3\.2\.4$/m);
  });

  it("TC-DOC-002: no runner prints WF-E303 and exits 3", () => {
    const r = repo({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    const out = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(out.code).toBe(3);
    expect(out.stdout).toMatch(/^runner: none found: WF-E303$/m);
    expect(out.stderr).toMatch(FR103);
    expect(out.stderr).toContain("WF-E303");
  });

  it("TC-DOC-003: a runner per package and the interpreter", async () => {
    const r = repo({
      base: {
        "packages/api/package.json": JSON.stringify({ devDependencies: { vitest: "^3" } }),
        ...installed("packages/api/", "vitest", "3.2.4", "vitest.mjs"),
        "packages/web/package.json": JSON.stringify({ devDependencies: { jest: "^29" } }),
        ...installed("packages/web/", "jest", "29.7.0", "bin/jest.js"),
        "packages/api/src/a.ts": "export const a = 1;\n",
        "packages/web/src/b.js": "export const b = 1;\n",
        "tools/c.py": "C = 1\n",
      },
      head: {
        "packages/api/src/a.ts": "export const a = 2;\n",
        "packages/web/src/b.js": "export const b = 2;\n",
        "tools/c.py": "C = 2\n",
      },
    });
    const out = await runAsync(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(out.stdout).toMatch(/^runner: vitest 3\.2\.4 \(packages\/api\)$/m);
    expect(out.stdout).toMatch(/^runner: jest 29\.7\.0 \(packages\/web\)$/m);
    // The interpreter a run would pick on this host, or the error it would stop on (no pytest).
    expect(out.stdout).toMatch(
      /^runner: pytest (?:\S+ )?\(assumed; no pytest configuration found; (?:interpreter: \S+ 3\.\d+\.\d+, from |no usable interpreter: WF-E30[45]\))/m,
    );
    expect(out.stdout).not.toContain(r.dir);
  });

  it("m2: wf doctor --issue works outside a repository and with a broken config (FR-116)", () => {
    const outside = privateTmp();
    const none = runInProcess(["doctor", "--issue"], outside, { PATH: process.env["PATH"] });
    expect(none.code, none.stderr).toBe(0);
    expect(none.stdout).toContain("repo: not inside a git repository");
    expect(none.stdout).toContain("config: none (defaults)");
    const r = repo({
      base: { "src/a.ts": "a\n", "wouldfail.config.json": "{ not json" },
      head: { "src/a.ts": "b\n" },
    });
    const broken = runInProcess(["doctor", "--issue"], r.dir, repoEnv(r));
    expect(broken.code, broken.stderr).toBe(0);
    expect(broken.stdout).toContain("config: wouldfail.config.json");
    expect(broken.stdout).not.toContain("repo: not inside");
  });

  it("wf report-path prints <git-dir>/wouldfail/last-report.json and exits 0 (N-W21)", () => {
    const r = repo({ base: { "a.txt": "a\n" } });
    const out = runInProcess(["report-path"], r.dir, repoEnv(r));
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toMatch(/\/\.git\/wouldfail\/last-report\.json$/);
  });

  it("wf schema report prints the shipped schema byte for byte (FR-106)", () => {
    const out = runInProcess(["schema", "report"], tmpdir());
    expect(out.code).toBe(0);
    expect(out.stdout).toBe(readFileSync("schema/report.v1.json", "utf8"));
  });
});

describe("TC-BEN-117 / BT-17 (E level): FR-103 errors and deterministic JSON", () => {
  const NO_NOISE = (stderr: string) => {
    expect(stderr).toMatch(FR103);
    expect(stderr).not.toMatch(/^usage: git|^\s+at .+:\d+:\d+\)?$/m);
  };

  it("outside git: WF-E301 in the FR-103 shape, exit 3", async () => {
    const out = await runAsync([], privateTmp(), { PATH: process.env["PATH"] });
    expect(out.code).toBe(3);
    expect(out.stderr).toContain("WF-E301");
    NO_NOISE(out.stderr);
  }, 60_000);

  it("no runner and an unsupported runner version: WF-E303 and WF-E304, exit 3", async () => {
    const none = repo({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/a.ts": "export function a(n: number) {\n  return n > 1;\n}\n" },
    });
    const missing = await runAsync(["main...feature"], none.dir, repoEnv(none));
    expect(missing.code, missing.stderr).toBe(3);
    expect(missing.stderr).toContain("WF-E303");
    NO_NOISE(missing.stderr);
    const old = repo({
      base: {
        "package.json": JSON.stringify({ devDependencies: { vitest: "^2" } }),
        "node_modules/vitest/package.json": '{ "name": "vitest", "version": "2.1.0" }',
        "node_modules/vitest/vitest.mjs": "\n",
        "src/a.ts": "export const a = 1;\n",
      },
      head: { "src/a.ts": "export function a(n: number) {\n  return n > 1;\n}\n" },
    });
    const unsupported = await runAsync(["main...feature"], old.dir, repoEnv(old));
    expect(unsupported.code, unsupported.stderr).toBe(3);
    expect(unsupported.stderr).toContain("WF-E304");
    NO_NOISE(unsupported.stderr);
  }, 180_000);

  it("red baseline: WF-E306 in the FR-103 shape, exit 3, no test output on stderr", async () => {
    const r = repo({
      base: {
        ...NODE_TEST_REPO.base,
        "src/a.test.ts":
          'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("red", () => {\n  assert.equal(1, 2, "SECRET-OUTPUT");\n});\n',
      },
      worktree: NODE_TEST_REPO.worktree ?? {},
    });
    const out = await runAsync([], r.dir, repoEnv(r));
    expect(out.code, out.stderr).toBe(3);
    expect(out.stderr).toContain("WF-E306");
    NO_NOISE(out.stderr);
  }, 180_000);

  it("JSON of two runs is byte-identical after stripping timing, run.startedAt and the canary counts", async () => {
    const r = repo(NODE_TEST_REPO);
    // PE-49: the canary counts are run information, checked before they are left out.
    const strip = (text: string) => JSON.stringify(withoutRunInfo(JSON.parse(text)));
    const first = await runAsync(["--format", "json"], r.dir, repoEnv(r));
    const second = await runAsync(["--format", "json"], r.dir, repoEnv(r));
    expect(first.code, first.stderr).toBe(1);
    expect(strip(second.stdout)).toBe(strip(first.stdout));
  }, 240_000);
});
