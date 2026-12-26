// `wouldfail demo` (FR-90, R26): TC-DEM-003 (cwd untouched, temp removed), TC-DEM-005 (fixture
// domain), TC-DEM-009 (type stripping gate), and the copy-then-run shape of TC-DEM-001/008. The
// real run is the execution core's; here it is a stand-in that records what it was given.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_LAST_LINE, demoTempDir, requireTypeStripping, runDemo } from "../../src/cli/demo.ts";
import { WouldfailError } from "../../src/core/errors.ts";
import { createLogger } from "../../src/core/log.ts";
import { prepareDemoRepo } from "../../src/core/pipeline.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXAMPLE = join(ROOT, "examples/retry");
const logger = createLogger({
  verbosity: "quiet",
  format: "text",
  write: () => {},
  clock: { now: () => 0, monotonic: () => 0 },
});
const env = { PATH: process.env["PATH"], HOME: process.env["HOME"] };
const prepare = (dir: string) =>
  prepareDemoRepo(dir, {
    copyTree: (from, to) => cpSync(from, to, { recursive: true, dereference: false }),
    logger,
    parentEnv: env,
  });
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) {
    c();
  }
});

describe("TC-DEM-009: gated on process.features.typescript", () => {
  it("is an FR-103 WF-E304 (exit 3) naming the Node version and the fix, when stripping is off", () => {
    try {
      requireTypeStripping(false, "v24.1.0");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(WouldfailError);
      const e = error as WouldfailError;
      expect(e.code).toBe("WF-E304");
      expect(e.exitCode).toBe(3);
      expect(e.message).toContain("v24.1.0");
      expect(e.hint).toContain("--no-experimental-strip-types");
    }
    expect(() => requireTypeStripping(true, "v22.18.0")).not.toThrow();
  });

  it("never runs anything when stripping is off", async () => {
    let ran = false;
    await expect(
      runDemo({
        exampleDir: EXAMPLE,
        typescript: false,
        nodeVersion: "v24.1.0",
        prepare: () => "",
        run: async () => {
          ran = true;
          return 0;
        },
        stdout: () => {},
      }),
    ).rejects.toThrow(WouldfailError);
    expect(ran).toBe(false);
  });
});

describe("TC-DEM-010 / P6-R15: the demo's exit code", () => {
  it.each([
    [0, 0],
    [1, 0],
    [3, 3],
    [4, 4],
  ])("a run that exits %i makes the demo exit %i", async (run, demo) => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-demo-exit-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const code = await runDemo({
      exampleDir: EXAMPLE,
      typescript: true,
      nodeVersion: "v24.1.0",
      prepare: (dir) => dir,
      run: async () => run,
      stdout: () => {},
      tempRoot: tmp,
    });
    expect(code).toBe(demo);
  });
});

describe("the demo run (TC-DEM-001 / TC-DEM-003 / TC-DEM-008 shape)", () => {
  it("copies the example out of the package, runs on the uncommitted change, cleans up", async () => {
    const user: FixtureRepo = createFixtureRepo({
      base: { "a.txt": "a\n" },
      worktree: { "a.txt": "dirty\n" },
      untracked: { "new.txt": "n\n" },
    });
    cleanups.push(() => user.cleanup());
    const before = user.git(["status", "--porcelain"]);
    let seen = "";
    let changed = "";
    let out = "";
    const code = await runDemo({
      exampleDir: EXAMPLE,
      typescript: true,
      nodeVersion: process.version,
      prepare,
      run: async (cwd) => {
        seen = cwd;
        changed = git(cwd, ["status", "--porcelain"]);
        return 1;
      },
      stdout: (t) => {
        out += t;
      },
      verbose: true,
    });
    expect(code).toBe(0);
    expect(seen.split("/")).not.toContain("node_modules");
    expect(changed).toBe(" M src/retry.test.ts\n M src/retry.ts\n");
    expect(existsSync(seen)).toBe(false);
    expect(out.trimEnd().split("\n").at(-1)).toBe(DEMO_LAST_LINE);
    expect(out).toContain(`demo working directory: ${seen}`);
    expect(user.git(["status", "--porcelain"])).toBe(before);
  });

  it("keeps a cannot-measure exit code, and removes the copy even when the run throws", async () => {
    const base = {
      exampleDir: EXAMPLE,
      typescript: true,
      nodeVersion: "v22",
      prepare,
      stdout: () => {},
    };
    expect(await runDemo({ ...base, run: async () => 3 })).toBe(3);
    const root = mkdtempSync(join(tmpdir(), "wf-demo-root-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    await expect(
      runDemo({
        ...base,
        tempRoot: root,
        run: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(execFileSync("ls", ["-A", root], { encoding: "utf8" })).toBe("");
  });

  it("refuses a temp root inside node_modules (R26)", () => {
    const root = mkdtempSync(join(tmpdir(), "wf-nm-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const nm = join(root, "node_modules");
    cpSync(EXAMPLE, join(nm, "x"), { recursive: true });
    expect(() => demoTempDir(nm)).toThrow(/inside a node_modules directory/);
  });
});

describe("TC-DEM-005: the fixture", () => {
  it("is retry backoff: nextDelay(attempt, { baseMs, maxMs, maxAttempts })", () => {
    const source = readFileSync(join(EXAMPLE, "change/src/retry.ts"), "utf8");
    expect(source).toContain(
      "export function nextDelay(attempt: number, options: RetryOptions): number | null",
    );
    for (const key of ["baseMs", "maxMs", "maxAttempts"]) {
      expect(source).toContain(`readonly ${key}: number;`);
    }
  });

  it("its tests pass before and after the change under node --test with type stripping", () => {
    for (const side of ["base", "change"]) {
      const out = execFileSync(process.execPath, ["--test", "src/retry.test.ts"], {
        cwd: join(EXAMPLE, side),
        encoding: "utf8",
      });
      // execFileSync throws on a non-zero exit, so reaching here means the tests passed. Node 22
      // prints TAP to a pipe (`# fail 0`), Node 23+ the spec reporter (`ℹ fail 0`); accept both.
      expect(out).toMatch(/^(?:ℹ|#) fail 0$/m);
      expect(out).toMatch(/^(?:ℹ|#) pass [1-9]\d*$/m);
    }
  });
});
