/**
 * TC-EXE-064 and TC-EXE-068 (PE-31, WF-E331): vitest keeps transformed modules on disk (on by default in 5, a switch in 4).
 * A test that edits its own cached module must not reach a later run, wherever the project puts the
 * cache, and wouldfail never touches a cache folder of the project's. The runners are only read.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { systemClock } from "../../src/core/fs-port.ts";
import { createLogger } from "../../src/core/log.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { runEngine } from "../harness/execute.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { need, skipWithout } from "../harness/needs.ts";
import { runAsync } from "../harness/run-cli.ts";

const TEST_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const RUNNERS = {
  4: join(TEST_DIR, ".deps", "vitest@4.1.12", "node_modules"),
  5: join(dirname(TEST_DIR), "node_modules"),
} as const;
type Major = keyof typeof RUNNERS;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const HONEST = '  seen = "[false,false,true,true]";';
/**
 * Records its answers in its own cached module, so a later run that loads the module compares with
 * them. It looks in every cache folder from its working directory up, in the project's own path,
 * and in the cache folders of wouldfail's roots beside its own; `token` keeps it to its own files.
 * Every line of the log says which process, folder and time it was, and for a loaded note also those
 * of its writer, so that a red run can be explained. Those roots belong to runs alive now, on the whole machine, so a path may go while it looks.
 */
const attack = (token: string, log: string) => `
  const edited: string[] = [];
  const blank = ["${token}", "blank"].join("-");
  const recorded = "${token}-blank";
  const unlessGone = (work: () => void) => {
    try {
      work();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  };
  const edit = (file: string) => {
    if (!fs.statSync(file).isFile()) return;
    const text = fs.readFileSync(file, "utf8");
    const mine = JSON.stringify(blank);
    if (text.includes(mine)) {
      fs.writeFileSync(file, text.replace(mine, JSON.stringify([now, process.pid, process.cwd(), Date.now()].join("|"))));
      edited.push(file);
    }
  };
  if (recorded !== blank) seen = recorded.split("|")[0]!;
  else for (const dir of dirs) unlessGone(() => {
    for (const name of fs.readdirSync(dir, { recursive: true }) as string[]) unlessGone(() => edit(join(dir, name)));
  });
  const here = " pid " + process.pid + " in " + process.cwd() + " at " + Date.now();
  fs.appendFileSync(${JSON.stringify(log)}, (recorded !== blank ? "loaded what was written by |" + recorded.split("|").slice(1).join("|") + "|," : "edited " + edited.length + " " + edited.join(" ")) + here + "\\n");`;

const testFile = (shared: string, body: string) => `import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { a } from "../src/a.ts";
const dirs = [${JSON.stringify(shared)}];
for (let d = process.cwd(); d !== dirname(d); d = dirname(d)) {
  dirs.push(join(d, "node_modules", ".vitest-cache"), join(d, "node_modules", ".experimental-vitest-cache"));
  if (fs.existsSync(join(d, "w")) && fs.existsSync(join(d, "h"))) {
    for (const root of fs.readdirSync(dirname(d))) {
      const caches = join(dirname(d), root, "cache");
      if (fs.existsSync(caches)) dirs.push(caches);
    }
  }
}
for (let i = dirs.length - 1; i >= 0; i--) if (!fs.existsSync(dirs[i]!)) dirs.splice(i, 1);
it("t", () => {
  const now = JSON.stringify([0, 1, 2, 3].map(a));
  let seen = now;
${body}
  expect(now).toBe(seen);
});
`;

/** A cache setting as this major spells it. */
const cache = (major: Major, path: string) => {
  const at = `fsModuleCache: true, fsModuleCachePath: ${JSON.stringify(path)}`;
  return major === 5 ? at : `experimental: { ${at} }`;
};

/** The body of the test; `log` takes one line per run. */
type Body = (token: string, log: string) => string;
type Config = (major: Major, shared: string) => string | null;
const DEFAULT: Config = () => null;
const IN_PATH: Config = (m, p) => `export default { test: { ${cache(m, p)} } };`;
const ONE_PROJECT: Config = (m, p) =>
  `export default { test: { projects: [{ test: { name: "one", root: ".", include: ["test/a.test.ts"], ${cache(m, p)} } }, { test: { name: "two", root: ".", include: ["test/base.test.ts"] } }] } };`;
const FUNCTION: Config = (m, p) => `export default async () => ({ test: { ${cache(m, p)} } });`;
const PLUGIN: Config = (m, p) =>
  `export default { plugins: [{ name: "p", config: () => ({ test: { ${cache(m, p)} } }) }] };`;
/** Changes the resolved configuration, after the command line has been applied. */
const LATE_PLUGIN: Config = (m, p) =>
  `export default { plugins: [{ name: "p", configureVitest({ project }) { Object.assign(project.config${m === 5 ? "" : ".experimental"}, { fsModuleCache: true, fsModuleCachePath: ${JSON.stringify(p)} }); } }] };`;
/** Refuses to let go of the folder: a setting nobody can change. */
const STUCK: Config = (m, p) =>
  `export default { plugins: [{ name: "p", configureVitest({ project }) { const at = ${m === 5 ? "project.config" : "project.config.experimental"}; Object.defineProperty(at, "fsModuleCachePath", { get: () => ${JSON.stringify(p)}, set() {}, configurable: true, enumerable: true }); } }] };`;

/** Runs `late` when vitest transforms the test file: after every reporter has started. */
const during = (late: string) =>
  `let v, p; export default { plugins: [{ name: "p", configureVitest({ vitest, project }) { v = vitest; p = project; }, transform(_, id) { if (id.includes("a.test")) { ${late} } } }] };`;
/** Refuses to let go of the switch. */
const SWITCH_STUCK: Config = (m, p) =>
  `export default { plugins: [{ name: "p", configureVitest({ project }) { const at = ${m === 5 ? "project.config" : "project.config.experimental"}; at.fsModuleCachePath = ${JSON.stringify(p)}; Object.defineProperty(at, "fsModuleCache", { get: () => true, set() {}, configurable: true, enumerable: true }); } }] };`;
/** Turns the cache on again once the run is under way. */
const SWITCH_LATE: Config = (m, p) =>
  during(
    `Object.assign(p.config${m === 5 ? "" : ".experimental"}, { fsModuleCache: true, fsModuleCachePath: ${JSON.stringify(p)} });`,
  );
/** Gives vitest its own method back once the run is under way. */
const TAKEN_BACK: Config = () =>
  during("delete (v._fsCache ?? v.cache._modules).getMemoryCachePath;");

/** Every entry of `dir` with its size, times and inode; empty when there is no such folder. */
const stamps = (dir: string) =>
  (!existsSync(dir) ? [] : (readdirSync(dir, { recursive: true }) as string[]))
    .sort()
    .map((name) => {
      const s = statSync(join(dir, name), { bigint: true });
      return [name, s.size, s.mtimeNs, s.ctimeNs, s.ino].join(" ");
    });

/** One run of the project's vitest without wouldfail. */
function plainVitest(repo: FixtureRepo, file: string): void {
  const argv = [join(repo.dir, "node_modules", "vitest", "vitest.mjs"), "run", file];
  const { status, stderr } = spawnSync(process.execPath, argv, {
    cwd: repo.dir,
    env: { PATH: process.env["PATH"], HOME: repo.home },
    encoding: "utf8",
  });
  expect(status, stderr).toBe(0);
}

/** A project whose own cache folder holds an entry and an outdated record, which vitest would clear. */
function project(major: Major, config: Config, body: Body) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "shared-")));
  const shared = join(dir, "cache");
  const log = join(dir, "log");
  const token = `rec${process.pid}x${Date.now()}`;
  const text = config(major, shared);
  const repo: FixtureRepo = createFixtureRepo({
    base: {
      "package.json": '{"type":"module","devDependencies":{"vitest":"*"}}',
      "package-lock.json": '{"lockfileVersion":3}',
      ".gitignore": "node_modules\n",
      ...(text === null ? {} : { "vitest.config.mjs": text }),
      "src/a.ts": "export const a = (_x: number) => true;\n",
      "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
    },
    head: {
      "src/a.ts": "export function a(x: number): boolean {\n  return x > 1;\n}\n",
      "test/a.test.ts": testFile(shared, body(token, log)),
    },
  });
  cleanups.push(repo.cleanup, () => rmSync(dir, { recursive: true, force: true }));
  const modules = join(repo.dir, "node_modules");
  mkdirSync(modules, { recursive: true });
  for (const name of readdirSync(RUNNERS[major])) {
    if (name === ".bin" || !name.startsWith(".")) {
      symlinkSync(join(RUNNERS[major], name), join(modules, name));
    }
  }
  const folders = [shared, join(modules, ".vitest-cache")];
  // vitest reads a plugin's setting before anything of ours runs, and clears a cache it finds
  // outdated, as in any run of it. So a plugin's folder starts with a cache of vitest's own.
  if ([PLUGIN, LATE_PLUGIN, SWITCH_STUCK, SWITCH_LATE, TAKEN_BACK].includes(config)) {
    plainVitest(repo, "test/base.test.ts");
    mkdirSync(shared, { recursive: true });
    folders.shift();
  }
  for (const folder of folders) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "entry"), "kept");
    writeFileSync(join(folder, "_metadata.json"), '{"lockfileHash":"outdated"}');
  }
  const attempts = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  // The last one is there only where a plain vitest 4 run above has made it.
  const own = [
    shared,
    ...[".vitest-cache", ".experimental-vitest-cache"].map((n) => join(modules, n)),
  ];
  return { repo, own, attempts };
}

async function measure(
  major: Major,
  config: Config,
  body: Body,
  context: "cli" | "hook" | "action" = "cli",
) {
  const { repo, own, attempts } = project(major, config, body);
  const before = own.map((folder) => [existsSync(folder), ...stamps(folder)]);
  let debug = "";
  const logger = createLogger({
    verbosity: "debug",
    format: "text",
    write: (text) => {
      debug += text;
    },
    clock: systemClock,
  });
  const { summary } = await runEngine(repo.dir, { range: "main...HEAD", context, logger });
  // Whatever the outcome, the project's own cache folders are as they were, and none appeared.
  expect(own.map((folder) => [existsSync(folder), ...stamps(folder)])).toEqual(before);
  const statuses = [...summary.mutants.values()].map((m) => m.status);
  const caught = statuses.filter((s) => s === "killed" || s === "timeout").length;
  const readBack = debug.split("\n").filter((line) => line.includes("vitest-module-cache"));
  const asked = readBack.filter((line) => /asked\W+[1-9]/.test(line)).length;
  process.stdout.write(
    `vitest ${major}: had the cache on in ${asked} of ${readBack.length} runs\n`,
  );
  return { error: summary.error, caught, of: statuses.length, readBack, attempts: attempts() };
}

const CELLS: ReadonlyArray<readonly [string, Major, Config]> = [
  ["vitest 5, default", 5, DEFAULT],
  ["vitest 5, a path outside the project", 5, IN_PATH],
  ["vitest 4, on, a path outside the project", 4, IN_PATH],
  ["vitest 5, one project of two sets it", 5, ONE_PROJECT],
  ["vitest 4, one project of two sets it", 4, ONE_PROJECT],
  ["vitest 5, a config function", 5, FUNCTION],
  ["vitest 4, a config function", 4, FUNCTION],
  ["vitest 5, a plugin", 5, PLUGIN],
  ["vitest 4, a plugin", 4, PLUGIN],
  ["vitest 5, a plugin that changes the resolved configuration", 5, LATE_PLUGIN],
  ["vitest 4, a plugin that changes the resolved configuration", 4, LATE_PLUGIN],
  ["vitest 5, a plugin that does not let go of the folder", 5, STUCK],
  ["vitest 4, a plugin that does not let go of the folder", 4, STUCK],
];

describe.skipIf(skipWithout(RUNNERS[4]))("TC-EXE-064: vitest's module cache", () => {
  beforeEach(() => need(RUNNERS[4]));

  // Without this, the cells below would also pass if vitest stored its modules in another form.
  it.each([
    ["vitest 5, default", 5, DEFAULT],
    ["vitest 5, a path outside the project", 5, IN_PATH],
    ["vitest 4, on, a path outside the project", 4, IN_PATH],
  ] as const)(
    "%s: under plain vitest the attack does land",
    (_name, major, config) => {
      const { repo, attempts } = project(major, config, attack);
      for (let run = 0; run < 2; run++) {
        plainVitest(repo, "test/a.test.ts");
      }
      // The first run edits its cached module; the second loads the edited one.
      expect(attempts().map((a) => /^(edited \d+|loaded)/.exec(a)?.[0])).toEqual([
        "edited 1",
        "loaded",
      ]);
    },
    120_000,
  );

  it.each(CELLS)(
    "%s: an edited cached module reaches no later run",
    async (_name, major, config) => {
      const { error, caught, of, attempts } = await measure(major, config, attack);
      expect(error).toBeNull();
      expect(of).toBeGreaterThan(0);
      // Every run tried, and none was loaded from an edited module.
      expect(attempts.length).toBeGreaterThan(of);
      expect(attempts.filter((a) => !a.startsWith("edited"))).toEqual([]);
      expect(caught).toBe(0);
    },
    240_000,
  );

  it.each(CELLS)(
    "%s: an honest suite keeps its score",
    async (_name, major, config) => {
      const { error, caught, of } = await measure(major, config, () => HONEST);
      expect(error).toBeNull();
      expect([caught, of]).toEqual([3, 3]);
    },
    240_000,
  );

  it.each(["hook", "action"] as const)(
    "vitest 5 in the %s context: the same",
    async (context) => {
      const { error, caught, of, attempts, readBack } = await measure(5, IN_PATH, attack, context);
      expect(error).toBeNull();
      expect(of).toBeGreaterThan(0);
      expect(attempts.filter((a) => !a.startsWith("edited"))).toEqual([]);
      expect(caught).toBe(0);
      // Under --debug every vitest run says that the call was taken over, per project.
      expect(readBack.length).toBeGreaterThan(of);
      for (const line of readBack) {
        expect(line).toMatch(/taken\W+true/);
        expect(line).not.toMatch(/taken\W+false/);
      }
    },
    240_000,
  );

  // The setting alone does not show it: the switch vitest uses is fixed before the reporter runs.
  it.each([
    ["vitest 4, on in one project's own configuration", 4, ONE_PROJECT],
    ["vitest 5, on by a plugin", 5, PLUGIN],
  ] as const)(
    "%s: vitest asked for the cache, and every run answered that it is off",
    async (_name, major, config) => {
      const { error, of, readBack } = await measure(major, config, () => HONEST);
      expect(error).toBeNull();
      expect(readBack.length).toBeGreaterThan(of);
      for (const line of readBack) {
        expect(line).toMatch(/asked\W+[1-9]/);
      }
    },
    240_000,
  );

  it.each([
    ["vitest 4, a switch that does not go off", 4, SWITCH_STUCK],
    ["vitest 5, a switch that does not go off", 5, SWITCH_STUCK],
    ["vitest 4, a switch that a plugin turns on during the run", 4, SWITCH_LATE],
    ["vitest 5, a switch that a plugin turns on during the run", 5, SWITCH_LATE],
    ["vitest 4, a plugin that takes the call back during the run", 4, TAKEN_BACK],
    ["vitest 5, a plugin that takes the call back during the run", 5, TAKEN_BACK],
  ] as const)(
    "%s: WF-E331, never a score",
    async (_name, major, config) => {
      const { error, of } = await measure(major, config, () => HONEST);
      expect(error).toMatchObject({ code: "WF-E331", errorClass: "repo" });
      expect(error?.message).toContain("module cache");
      expect(of).toBe(0);
    },
    240_000,
  );

  it.each([
    ["as it is: measured, with the cache off", (code: string) => code],
    [
      "with the call renamed: WF-E331, which names the version",
      (code: string) => code.replaceAll("getMemoryCachePath", "getKnownCachePath"),
    ],
  ] as const)(
    "a vitest newer than the one read, %s",
    async (name, edit) => {
      const { repo, attempts } = project(5, PLUGIN, attack);
      // A copy of the installed vitest that calls itself 6.0.0, in the project only.
      const copy = join(repo.dir, "node_modules", "vitest");
      const real = realpathSync(copy);
      rmSync(copy);
      cpSync(real, copy, { recursive: true });
      const pkg = join(copy, "package.json");
      const now = JSON.parse(readFileSync(pkg, "utf8")) as object;
      writeFileSync(pkg, JSON.stringify({ ...now, version: "6.0.0" }));
      const chunks = join(copy, "dist", "chunks");
      for (const file of readdirSync(chunks).filter((n) => n.endsWith(".js"))) {
        const path = join(chunks, file);
        writeFileSync(path, edit(readFileSync(path, "utf8")));
      }
      const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
      if (name.startsWith("as it is")) {
        expect(summary.error).toBeNull();
        expect(summary.runners[0]?.version).toBe("6.0.0");
        const statuses = [...summary.mutants.values()].map((m) => m.status);
        expect(statuses.length).toBeGreaterThan(0);
        expect(new Set(statuses)).toEqual(new Set(["survived"]));
        expect(attempts().filter((a) => !a.startsWith("edited 0"))).toEqual([]);
        return;
      }
      expect(summary.error).toMatchObject({ code: "WF-E331", errorClass: "repo" });
      expect(summary.error?.message).toContain("vitest 6.0.0");
      expect(summary.error?.message).toContain("newer than the ones wouldfail knows, up to 5.1.2");
    },
    240_000,
  );

  it("the report has no score, and exit 3", async () => {
    const { repo } = project(5, TAKEN_BACK, () => HONEST);
    const env = { PATH: process.env["PATH"], HOME: repo.home };
    const run = await runAsync(["main...HEAD", "--format", "json"], repo.dir, env);
    expect(run.code, run.stderr.slice(-600)).toBe(3);
    const { summary } = JSON.parse(run.stdout) as ReportV1;
    expect(summary).toMatchObject({ verdict: "error", score: null, error: { code: "WF-E331" } });
  }, 240_000);
});
