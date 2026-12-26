/**
 * Signals during Python generation through the real bundle (P4-F3, review FM1, R-PM6): a change
 * that adds two large modules keeps the helper busy; SIGINT and SIGTERM then end the run within
 * 2 s, kill the helper child, and leave no run root (helper copy, source copies). A dry run
 * sweeps a root that a killed run left behind. Needs an interpreter with pytest.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bundleOptions } from "../../scripts/build.mjs";
import { CALM_CONFIG, createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { requirePython, SKIP_PY } from "../harness/py-project.ts";
import { pytestPythons } from "../harness/python.ts";

const PYTHON = pytestPythons()[0];
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
let bundle = "";
let repo: FixtureRepo;

/** Two large stdlib modules of the interpreter under test, as new files of the change. */
function largeModules(): Record<string, string> {
  const code =
    "import importlib.util as u\nfor n in ('argparse', '_pydecimal', 'typing', 'inspect'):\n    s = u.find_spec(n)\n    print(s.origin if s else '')";
  const out = execFileSync(PYTHON as string, ["-I", "-c", code], { encoding: "utf8" });
  const paths = out
    .split("\n")
    .filter((p) => p.endsWith(".py"))
    .slice(0, 2);
  return Object.fromEntries(paths.map((p, i) => [`pkg/big${i}.py`, readFileSync(p, "utf8")]));
}

beforeAll(async () => {
  if (PYTHON === undefined) {
    return;
  }
  // A package-shaped bundle: the front end finds python/ next to a package.json named wouldfail.
  bundle = mkdtempSync(join(tmpdir(), "wf-pysig-"));
  mkdirSync(join(bundle, "bin"));
  mkdirSync(join(bundle, "python"));
  copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(bundle, "bin", "wouldfail.cjs"));
  copyFileSync(join(repoRoot, "package.json"), join(bundle, "package.json"));
  for (const f of ["wouldfail_helper.py", "wouldfail_pytest.py"]) {
    copyFileSync(join(repoRoot, "python", f), join(bundle, "python", f));
  }
  await build(
    bundleOptions({
      entryPoints: { cli: "src/cli/main.ts" },
      outdir: join(bundle, "dist"),
      version: "0.0.0",
    }),
  );
  repo = createFixtureRepo({
    base: {
      ...CALM_CONFIG,
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      "pkg/__init__.py": "",
      "tests/test_x.py": "def test_x():\n    assert True\n",
    },
    head: largeModules(),
  });
});

afterAll(() => {
  repo?.cleanup();
  if (bundle !== "") {
    rmSync(bundle, { recursive: true, force: true });
  }
});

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

const roots = (tmp: string) => readdirSync(tmp).filter((n) => n.startsWith("tmp-"));

function helperProcesses(tmp: string): string[] {
  const ps = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
  return ps.split("\n").filter((line) => line.includes(tmp) && line.includes(" -I -S "));
}

function run(tmp: string, extra: readonly string[] = []) {
  return spawn(
    process.execPath,
    [
      join(bundle, "bin", "wouldfail.cjs"),
      "main...feature",
      "--python",
      PYTHON as string,
      ...extra,
    ],
    {
      cwd: repo.dir,
      env: { PATH: process.env["PATH"] ?? "", HOME: repo.home, TMPDIR: tmp },
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
}

describe.skipIf(SKIP_PY || process.platform === "win32")(
  "TC-CLN-027: signals during Python generation (P4-F3, R-PM6)",
  () => {
    beforeEach(requirePython);
    it.each([
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const)(
      "%s: exit %i within 2 s, the helper killed, no run root left",
      async (signal, code) => {
        const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wf-pysig-tmp-")));
        try {
          const child = run(tmp);
          // The helper is at work once the first source copy exists.
          const busy = await until(
            () => roots(tmp).some((r) => existsSync(join(tmp, r, "work", "f1"))),
            60_000,
          );
          expect(busy).toBe(true);
          await sleep(300);
          const exited = new Promise<number | null>((resolve) =>
            child.on("exit", (c) => resolve(c)),
          );
          const sent = Date.now();
          child.kill(signal);
          expect(await exited).toBe(code);
          expect(Date.now() - sent).toBeLessThan(2000);
          expect(await until(() => helperProcesses(tmp).length === 0, 2000)).toBe(true);
          expect(roots(tmp)).toEqual([]);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      },
      120_000,
    );

    it.each([
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const)(
      "%s during the planner's compile checks: the run ends within 2 s, the helper and the root go (FD-2)",
      async (signal, code) => {
        const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wf-pysig-tmp-")));
        const log = join(tmp, "..", `${tmp.split("/").pop()}.log`);
        const fd = openSync(log, "w");
        try {
          const child = spawn(
            process.execPath,
            [
              join(bundle, "bin", "wouldfail.cjs"),
              "main...feature",
              "--python",
              PYTHON as string,
              "--debug",
            ],
            {
              cwd: repo.dir,
              env: { PATH: process.env["PATH"] ?? "", HOME: repo.home, TMPDIR: tmp },
              stdio: ["ignore", "ignore", fd],
            },
          );
          // version, then one `mutants` call per file (two files): a fourth helper spawn is a
          // compile check, run synchronously by the planner.
          const spawns = () => (readFileSync(log, "utf8").match(/python-helper/g) ?? []).length;
          expect(await until(() => spawns() >= 4, 120_000)).toBe(true);
          // Still planning: no pytest process has started yet.
          expect(readFileSync(log, "utf8")).not.toMatch(/pytest-spawn/);
          const exited = new Promise<[number | null, string | null]>((resolve) =>
            child.on("exit", (c, s) => resolve([c, s])),
          );
          const sent = Date.now();
          child.kill(signal);
          const [status, killedBy] = await exited;
          expect(Date.now() - sent).toBeLessThan(2000);
          // In the compile-check window the signal takes its default action (a shell reports
          // 128 + n); just outside it the handler exits with the same number.
          expect(status === code || killedBy === signal).toBe(true);
          expect(await until(() => helperProcesses(tmp).length === 0, 2000)).toBe(true);
          expect(await until(() => roots(tmp).length === 0, 5000)).toBe(true);
        } finally {
          closeSync(fd);
          rmSync(log, { force: true });
          rmSync(tmp, { recursive: true, force: true });
        }
      },
      240_000,
    );

    it("a dry run sweeps a root a killed run left behind", async () => {
      const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wf-pysig-tmp-")));
      try {
        const stale = join(tmp, "tmp-stale1");
        mkdirSync(join(stale, "work"), { recursive: true });
        writeFileSync(join(stale, "abc.py"), "# helper copy\n");
        const owner = {
          magic: "wf1",
          pid: 2 ** 22 + 1,
          uid: process.getuid?.() ?? 0,
          startedAt: new Date().toISOString(),
          version: "0.0.0",
          runId: "dead",
          reaper: null,
        };
        writeFileSync(join(stale, ".owner.json"), JSON.stringify(owner));
        const child = run(tmp, ["--dry-run", "--format", "json"]);
        const exited = new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
        expect(await exited).toBe(0);
        expect(existsSync(stale)).toBe(false);
        expect(roots(tmp)).toEqual([]);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }, 600_000);
  },
);
