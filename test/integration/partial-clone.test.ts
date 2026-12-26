/**
 * "Partial clones (WF-E329)": a blobless clone whose base-side file versions are only on the
 * promisor remote. wouldfail never downloads them, so the run stops with WF-E329 (class repo,
 * exit 3), never an internal error. The hint's command, run once in a normal shell, lets git
 * download what the check needs, and the next run gives a real verdict. Detection comes from the
 * repository's state, so a missing blob read directly (a base file) is WF-E329 too.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import { ERROR_CATALOGUE, WouldfailError } from "../../src/core/errors.ts";
import { silentLogger } from "../../src/core/log.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { readFileAt } from "../../src/git/blobs.ts";
import { createGit } from "../../src/git/exec.ts";
import { prPayload, runStep, stepEnv } from "../harness/action.ts";
import {
  CALM,
  CALM_CONFIG,
  createFixtureRepo,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { readLastReport, stop } from "../harness/hook.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) {
    c();
  }
});

const SRC_BASE = "export function cap(n: number, max: number): number {\n  return n;\n}\n";
const SRC_HEAD =
  "export function cap(n: number, max: number): number {\n  return n > max ? max : n;\n}\n";
const TEST_BASE = 'import { it } from "vitest";\nit("x", () => {});\n';
const TEST_HEAD =
  'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(2, 3)).toBe(2);\n});\n';

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/** A branch name that runs `touch pwned` if pasted unquoted into a shell. */
const HOSTILE = ["x;touch$", "{IFS}pwned"].join("");
const FULL_SHA = /^[0-9a-f]{40}$/;

interface Clone {
  readonly dir: string;
  readonly origin: FixtureRepo;
  readonly home: string;
  /** Where the logging upload-pack records every request the remote gets. */
  readonly requests: string;
}

/**
 * A blobless clone of a fixture repo over file://, `feature` checked out, `main` a local branch,
 * and `HOSTILE` a branch at `feature`. The remote's upload-pack is a script that records every
 * request, so a test can tell whether anything was fetched.
 */
function blobless(
  options: { config?: string; rename?: boolean; filter?: "blob:none" | "tree:0" } = {},
): Clone {
  const origin = createFixtureRepo({
    base: {
      "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
      "wouldfail.config.json": options.config ?? (CALM_CONFIG["wouldfail.config.json"] as string),
      "src/cap.ts": SRC_BASE,
      "test/cap.test.ts": TEST_BASE,
    },
    head: { "src/cap.ts": SRC_HEAD, "test/cap.test.ts": TEST_HEAD },
    ...(options.rename === true ? { headRenames: { "src/cap.ts": "src/limit.ts" } } : {}),
  });
  cleanups.push(() => origin.cleanup());
  git(origin.dir, "config", "uploadpack.allowFilter", "true");
  git(origin.dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-partial-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const requests = join(root, "requests.log");
  const uploadPack = join(root, "upload-pack.sh");
  writeFileSync(uploadPack, `#!/bin/sh\necho "$@" >> '${requests}'\nexec git-upload-pack "$@"\n`);
  chmodSync(uploadPack, 0o755);
  const dir = join(root, "clone");
  execFileSync(
    "git",
    [
      "clone",
      "-q",
      `--filter=${options.filter ?? "blob:none"}`,
      "--no-checkout",
      `file://${origin.dir}`,
      dir,
    ],
    { stdio: "ignore" },
  );
  git(dir, "-c", "protocol.file.allow=always", "checkout", "-q", "feature");
  git(dir, "branch", "-q", "main", "origin/main");
  git(dir, "branch", "-q", HOSTILE, "feature");
  git(dir, "config", "remote.origin.uploadpack", uploadPack);
  rmSync(requests, { force: true });
  if (!linkDeps({ ...origin, dir } as FixtureRepo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  }
  return { dir, origin, home: origin.home, requests };
}

const missingFrom = (dir: string, rev: string) =>
  git(dir, "rev-list", "--no-walk", "--objects", "--missing=print", rev)
    .split("\n")
    .filter((l) => l.startsWith("?"));

/** The command inside the WF-E329 hint, or "" when there is none. */
const hintCommand = (text: string) => /`(git diff -M --stat [^`]+)`/.exec(text)?.[1] ?? "";

/** The hint names two full shas wouldfail resolved, and nothing of the branch name. */
function expectShaOnlyHint(text: string, base: string, head: string): void {
  const command = hintCommand(text);
  const [, , , , a, b, ...rest] = command.split(" ");
  expect(command, text).not.toBe("");
  expect(rest).toEqual([]);
  expect(a).toMatch(FULL_SHA);
  expect(b).toMatch(FULL_SHA);
  expect([a, b]).toEqual([base, head]);
  expect(text).not.toContain("pwned");
  expect(text).not.toContain("touch");
}

describe("WF-E329: a partial clone missing objects the check needs", () => {
  it("is WF-E329, class repo, exit 3, fetches nothing; the hint's command fixes it; then a real verdict", async () => {
    const { dir, home, requests } = blobless();
    // The base version of the changed source file is only on the remote.
    const before = missingFrom(dir, "main");
    expect(before.length).toBeGreaterThan(0);
    const env = { PATH: process.env["PATH"], HOME: home };
    const first = await runAsync(["main...feature", "--format", "json"], dir, env);
    // It stops before anything is measured: exit 3 and the diagnostic, with the named code. In
    // the CLI an error this early prints only the FR-103 diagnostic on stderr, in every format;
    // the code and class in a JSON report are asserted on the Action's results.json below.
    expect(first.code, first.stderr).toBe(3);
    expect(first.stderr).toMatch(/WF-E329: this repository is a partial clone/);
    expect(ERROR_CATALOGUE["WF-E329"].errorClass).toBe("repo");
    expect(first.stderr).not.toMatch(/WF-E401/);
    // No network: the remote got no request and the same objects are still missing.
    expect(existsSync(requests)).toBe(false);
    expect(missingFrom(dir, "main")).toEqual(before);
    // The hint, run once in a normal shell (file:// stands in for the user's https remote).
    const base = git(dir, "merge-base", "main", "feature").trim();
    const head = git(dir, "rev-parse", "feature").trim();
    expectShaOnlyHint(first.stderr, base, head);
    git(dir, "-c", "protocol.file.allow=always", ...hintCommand(first.stderr).split(" ").slice(1));
    // The positive control for the logger: the user's own command did reach the remote.
    expect(readFileSync(requests, "utf8")).not.toBe("");
    expect(missingFrom(dir, "main")).toEqual([]);
    const second = await runAsync(["main...feature", "--format", "json"], dir, env);
    const after = JSON.parse(second.stdout) as ReportV1;
    expect(after.summary.error, second.stderr).toBeNull();
    expect(["pass", "warn", "fail"]).toContain(after.summary.verdict);
  }, 300_000);

  it("a branch named like a shell command never reaches the output: shas only, every format", async () => {
    const { dir, home } = blobless();
    const env = { PATH: process.env["PATH"], HOME: home };
    // Named in a range, the branch is refused before any git call (WF-E202), and nothing runs.
    const named = await runAsync([`main...${HOSTILE}`, "--format", "json"], dir, env);
    expect(named.code, named.stderr).toBe(2);
    expect(named.stderr).toContain("WF-E202");
    // Checked out, it is HEAD: the hint must still name shas, never the branch.
    git(dir, "checkout", "-q", HOSTILE);
    const base = git(dir, "merge-base", "main", "HEAD").trim();
    const head = git(dir, "rev-parse", "HEAD").trim();
    for (const format of ["pretty", "json", "markdown", "agent"]) {
      const run = await runAsync(["main...HEAD", "--format", format], dir, env);
      expect(run.code, `${format}: ${run.stderr}`).toBe(3);
      expect(run.stderr).toContain("WF-E329");
      expectShaOnlyHint(run.stderr, base, head);
      expect(run.stdout).not.toContain("pwned");
    }
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  }, 300_000);

  it("a renamed file (-M) whose base version is missing is WF-E329 as well", async () => {
    const { dir, home, requests } = blobless({ rename: true });
    // The rename, from the trees alone: a `git diff -M` here would fetch the missing blobs.
    expect(git(dir, "ls-tree", "-r", "--name-only", "main")).toMatch(/^src\/cap\.ts$/m);
    expect(git(dir, "ls-tree", "-r", "--name-only", "feature")).toMatch(/^src\/limit\.ts$/m);
    expect(git(dir, "ls-tree", "-r", "--name-only", "feature")).not.toMatch(/^src\/cap\.ts$/m);
    const env = { PATH: process.env["PATH"], HOME: home };
    const run = await runAsync(["main...feature", "--format", "json"], dir, env);
    expect(run.code, run.stderr).toBe(3);
    expect(run.stderr).toContain("WF-E329");
    expect(existsSync(requests)).toBe(false);
    const base = git(dir, "merge-base", "main", "feature").trim();
    expectShaOnlyHint(run.stderr, base, git(dir, "rev-parse", "feature").trim());
  }, 300_000);

  it("the hook blocks with NOT MEASURED and the code; it never allows silently", async () => {
    const clone = blobless();
    git(clone.dir, "checkout", "-q", HOSTILE);
    // The fixture origin has `feature` checked out, so the clone's origin/HEAD names it: point it
    // at main, the default branch the hook takes its base from, as a real clone would have.
    git(clone.dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    // An agent's uncommitted edit on top, as a Stop would see it.
    writeFileSync(join(clone.dir, "src/cap.ts"), SRC_HEAD.replace("max : n", "max : n + 0"));
    const before = missingFrom(clone.dir, "main");
    expect(before.length).toBeGreaterThan(0);
    const result = await stop({ ...clone.origin, dir: clone.dir } as FixtureRepo, {
      env: { PATH: process.env["PATH"], HOME: clone.home },
    });
    const said = `requests ${existsSync(clone.requests)}, missing before ${before.length}, after ${missingFrom(clone.dir, "main").length}\n${result.stdout}\n${result.log}`;
    expect(existsSync(clone.requests), said).toBe(false);
    expect(result.decision.action, said).toBe("block");
    const reason = (JSON.parse(result.stdout) as { reason?: string }).reason ?? "";
    // On a failure, show which range the hook took (a wrong origin/HEAD measured the wrong base).
    const reportPath = join(clone.dir, ".git", "wouldfail", "last-report.json");
    const last = existsSync(reportPath)
      ? readLastReport({ ...clone.origin, dir: clone.dir } as FixtureRepo)
      : null;
    const seen = `${said}\nrange ${JSON.stringify(last?.run.range ?? null)}`;
    expect(reason.split("\n")[0], seen).toMatch(/^## wouldfail: NOT MEASURED.* · WF-E329$/);
    expect(`${result.stdout}${result.stderr}${result.log}`).not.toContain("pwned");
    expect(existsSync(clone.requests)).toBe(false);
  }, 300_000);

  it("the Action on a blob:none checkout: gate fails, NOT MEASURED, WF-E329 class repo in results.json", async () => {
    const clone = blobless({ config: JSON.stringify({ ...CALM, mode: "gate" }) });
    const baseSha = git(clone.dir, "rev-parse", "main").trim();
    const headSha = git(clone.dir, "rev-parse", "feature").trim();
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: baseSha, head: headSha }),
      inputs: { mode: "analyze" },
      workspace: clone.dir,
      extra: { HOME: clone.home },
    });
    cleanups.push(() => s.cleanup());
    const result = await runStep(s, defaultEngine);
    expect(result.code, result.stderr).not.toBe(0);
    const written = JSON.parse(
      readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8"),
    ) as ReportV1;
    expect(written.summary.verdict).toBe("error");
    expect(written.summary.error).toMatchObject({ code: "WF-E329", class: "repo" });
    const heading =
      s
        .summary()
        .split("\n")
        .find((l) => l.startsWith("### ")) ?? "";
    expect(heading).toContain("NOT MEASURED");
    expect(s.summary()).toContain("WF-E329");
    expect(s.summary()).not.toMatch(/PASS|🟢/);
    expect(existsSync(clone.requests)).toBe(false);
  }, 300_000);

  it("a missing blob read directly (a base file) is WF-E329 too, not an internal error", () => {
    const { dir } = blobless();
    const port = createGit({
      cwd: dir,
      context: "cli",
      logger: silentLogger(),
      parentEnv: process.env,
    });
    let error: unknown = null;
    try {
      readFileAt(port, "main", "src/cap.ts");
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(WouldfailError);
    expect((error as WouldfailError).code).toBe("WF-E329");
  });

  it("an ordinary clone with a missing object is still WF-E401: the state decides, not the text", () => {
    const origin = createFixtureRepo({ base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
    cleanups.push(() => origin.cleanup());
    const port = createGit({
      cwd: origin.dir,
      context: "cli",
      logger: silentLogger(),
      parentEnv: process.env,
    });
    let error: unknown = null;
    try {
      port.ok(["cat-file", "-p", "--end-of-options", "0".repeat(40)], (stderr) => {
        return new WouldfailError("WF-E401", `internal error: ${stderr}`);
      });
    } catch (e) {
      error = e;
    }
    expect((error as WouldfailError).code).toBe("WF-E401");
  });
});

// PS-29 follow-up: a treeless clone (`--filter=tree:0`, which actions/checkout offers through its
// `filter` input) leaves out trees as well as blobs. It must be measured, or WF-E329 with a command
// that really repairs it: never another error, and nothing fetched by wouldfail itself.
describe("WF-E329 on a treeless clone (--filter=tree:0)", () => {
  it("CLI: WF-E329 with a sha-only hint, nothing fetched; the hint's command repairs it; then a real verdict", async () => {
    const { dir, home, requests } = blobless({ filter: "tree:0" });
    // The base commit's trees are only on the remote.
    const before = missingFrom(dir, "main");
    expect(before.length).toBeGreaterThan(0);
    const env = { PATH: process.env["PATH"], HOME: home };
    const first = await runAsync(["main...feature", "--format", "json"], dir, env);
    const said = `${first.code}\n${first.stderr}\nmissing ${before.length}`;
    expect(first.code, said).toBe(3);
    expect(first.stderr, said).toMatch(/WF-E329: this repository is a partial clone/);
    expect(first.stderr, said).not.toMatch(/WF-E401|WF-E1|WF-E2/);
    expect(existsSync(requests), said).toBe(false);
    expect(missingFrom(dir, "main")).toEqual(before);
    const base = git(dir, "merge-base", "main", "feature").trim();
    const head = git(dir, "rev-parse", "feature").trim();
    expectShaOnlyHint(first.stderr, base, head);
    git(dir, "-c", "protocol.file.allow=always", ...hintCommand(first.stderr).split(" ").slice(1));
    expect(readFileSync(requests, "utf8")).not.toBe("");
    const second = await runAsync(["main...feature", "--format", "json"], dir, env);
    const after = second.stdout.trim().startsWith("{")
      ? (JSON.parse(second.stdout) as ReportV1)
      : null;
    expect(after?.summary.error ?? null, second.stderr).toBeNull();
    expect(["pass", "warn", "fail"]).toContain(after?.summary.verdict);
  }, 300_000);

  it("Action: gate fails, NOT MEASURED, WF-E329 class repo in results.json, nothing fetched", async () => {
    const clone = blobless({ filter: "tree:0", config: JSON.stringify({ ...CALM, mode: "gate" }) });
    const baseSha = git(clone.dir, "rev-parse", "main").trim();
    const headSha = git(clone.dir, "rev-parse", "feature").trim();
    const s = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: baseSha, head: headSha }),
      inputs: { mode: "analyze" },
      workspace: clone.dir,
      extra: { HOME: clone.home },
    });
    cleanups.push(() => s.cleanup());
    const result = await runStep(s, defaultEngine);
    expect(result.code, result.stderr).not.toBe(0);
    const written = JSON.parse(
      readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8"),
    ) as ReportV1;
    expect(written.summary.verdict, result.stderr).toBe("error");
    expect(written.summary.error).toMatchObject({ code: "WF-E329", class: "repo" });
    expect(s.summary()).toContain("NOT MEASURED");
    expect(s.summary()).toContain("WF-E329");
    expect(s.summary()).not.toMatch(/PASS|🟢/);
    expect(existsSync(clone.requests)).toBe(false);
  }, 300_000);
});
