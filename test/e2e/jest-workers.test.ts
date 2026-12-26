/**
 * BT-4 / BT-14: jest's worker processes die with the run. A worker's command line names the jest
 * install (`node_modules/jest-worker/build/workers/processChild.js`), not the run roots, so a
 * check that looks for processes mentioning the roots cannot see one that leaks. This test takes
 * the worker pids from the process tree under wouldfail while the baseline runs, signals
 * wouldfail, and checks that every one of those pids is gone.
 * SIGALRM is how the bench harness ends a run that hits its time limit (`perl -e 'alarm ...'`).
 */
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions } from "../../scripts/build.mjs";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const HAS_JEST = existsSync(join(repoRoot, "test", ".deps", "jest@29.7.0"));
const TMP = realpathSync(tmpdir());
let bundle = "";
let repo: FixtureRepo;

const SLOW_TEST = (name: string) =>
  [
    'const { a } = require("../src/a.js");',
    `test("${name}", async () => {`,
    "  await new Promise((r) => setTimeout(r, 20000));",
    "  expect(a(2)).toBe(true);",
    "}, 60000);",
    "",
  ].join("\n");

beforeAll(async () => {
  if (!HAS_JEST) {
    return;
  }
  bundle = mkdtempSync(join(tmpdir(), "wf-jw-"));
  mkdirSync(join(bundle, "bin"));
  copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(bundle, "bin", "wouldfail.cjs"));
  await build(
    bundleOptions({
      entryPoints: { cli: "src/cli/main.ts" },
      outdir: join(bundle, "dist"),
      version: "0.0.0",
      testFaults: true,
    }),
  );
  repo = createFixtureRepo({
    base: {
      "package.json": JSON.stringify({ name: "fx", private: true, devDependencies: { jest: "*" } }),
      "src/a.js": "module.exports = { a: () => true };\n",
      "test/a.test.js": 'test("x", () => {});\n',
    },
    head: {
      "src/a.js": "function a(x) {\n  return x > 1;\n}\nmodule.exports = { a };\n",
      // Two related test files, so jest runs the baseline in worker processes.
      "test/a.test.js": SLOW_TEST("a"),
      "test/b.test.js": SLOW_TEST("b"),
    },
  });
  linkDeps(repo, "jest@29.7.0");
}, 120_000);

afterAll(() => {
  repo?.cleanup();
  if (bundle !== "") {
    rmSync(bundle, { recursive: true, force: true });
  }
});

interface Proc {
  pid: number;
  ppid: number;
  command: string;
}

function table(): Proc[] {
  const ps = execFileSync("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  return ps
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] as string }));
}

/** jest worker processes anywhere below `root`. */
function workersUnder(root: number): number[] {
  const procs = table();
  const below = new Set([root]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs) {
      if (below.has(p.ppid) && !below.has(p.pid)) {
        below.add(p.pid);
        grew = true;
      }
    }
  }
  return procs
    .filter((p) => p.pid !== root && below.has(p.pid) && p.command.includes("jest-worker"))
    .map((p) => p.pid);
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) {
      return true;
    }
    await sleep(100);
  }
  return check();
}

describe.skipIf(process.platform === "win32" || !HAS_JEST)("jest workers die with the run", () => {
  it.each(["SIGINT", "SIGALRM", "SIGKILL"] as const)(
    "%s to wouldfail during a jest baseline leaves no jest worker",
    async (signal) => {
      const child = spawn(
        process.execPath,
        [join(bundle, "bin", "wouldfail.cjs"), "main...feature"],
        {
          cwd: repo.dir,
          env: { PATH: process.env["PATH"] ?? "", HOME: repo.home, TMPDIR: TMP },
          stdio: ["ignore", "ignore", "ignore"],
        },
      );
      const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
      const pid = child.pid as number;
      let workers: number[] = [];
      const started = await until(() => {
        workers = workersUnder(pid);
        return workers.length > 0;
      }, 60_000);
      try {
        expect(started).toBe(true);
        child.kill(signal);
        await exited;
        // The same 2 s bound as the SIGINT and SIGKILL rows of signals.test.ts.
        expect(await until(() => workers.every((w) => !alive(w)), 2000)).toBe(true);
      } finally {
        child.kill("SIGKILL");
        for (const w of workers.filter(alive)) {
          process.kill(w, "SIGKILL");
        }
      }
    },
    120_000,
  );
});
