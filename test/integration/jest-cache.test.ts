/**
 * TC-EXE-061 (PE-31): a weak jest suite rewrites its own cached transform with the answers it saw,
 * so that a later run would load them and every break would look caught. jest checks each cached
 * file against a checksum on its first line, so the attack writes a valid one. It worked on every
 * commit before the cache folder was emptied before every run.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runEngine } from "../harness/execute.ts";
import { createFixtureRepo } from "../harness/fixture-repo.ts";
import { need, skipWithout } from "../harness/needs.ts";

const TEST_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const JEST = join(TEST_DIR, ".deps", "jest@29.7.0", "node_modules");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const HONEST = '  seen = "[[1,0,1],[1,1,2],[0,2,3],[0,3,4]]";';

/** `log` gets one line per run: how many cached files it edited, and whether it was loaded edited. */
const attack = (shared: string, log: string) => `
  const blank = ["REC", "ORD"].join("_");
  const recorded = "REC_ORD";
  let edited = 0;
  // Its own process and its parent, never another run: jest's command line names the folder.
  const dirs = [${JSON.stringify(shared)}];
  for (const pid of [process.pid, process.ppid]) {
    const args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
    const found = /--cacheDirectory=(\\S+)/.exec(args);
    if (found) dirs.push(found[1]);
  }
  if (recorded !== blank) seen = recorded;
  else for (const dir of dirs.filter((d) => fs.existsSync(d))) {
    for (const name of fs.readdirSync(dir, { recursive: true })) {
      const file = join(dir, name);
      if (!fs.statSync(file).isFile() || file.endsWith(".map")) continue;
      const code = fs.readFileSync(file, "utf8").slice(33);
      const next = code.replace(/["']REC_ORD["']/, JSON.stringify(now));
      if (next === code) continue;
      const sum = createHash("sha1").update(next).digest("hex").slice(0, 32);
      fs.writeFileSync(file, sum + "\\n" + next);
      edited++;
    }
  }
  fs.appendFileSync(${JSON.stringify(log)}, edited + " " + (recorded !== blank) + "\\n");`;

const testFile = (body: string) => `const fs = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { a } = require("../src/a");
it("t", () => {
  const now = JSON.stringify([0, 1, 2, 3].map(a));
  let seen = now;
${body}
  expect(now).toBe(seen);
});
`;

type Config = (shared: string) => object | null;
const CELLS: ReadonlyArray<readonly [string, Config]> = [
  ["jest's default folder", () => null],
  ["a folder the project sets outside the sandbox", (cacheDirectory) => ({ cacheDirectory })],
];

async function measure(config: Config, body: (shared: string, log: string) => string) {
  const own = realpathSync(mkdtempSync(join(tmpdir(), "jest-own-")));
  const shared = join(own, "cache");
  const log = join(own, "log");
  const jest = config(shared);
  const repo = createFixtureRepo({
    base: {
      "package.json": JSON.stringify({
        devDependencies: { jest: "*" },
        ...(jest === null ? {} : { jest }),
      }),
      ".gitignore": "node_modules\n",
      "src/a.js": "exports.a = () => 0;\n",
      "test/base.test.js": 'it("x", () => {});\n',
    },
    head: {
      // Three changed lines a weak suite cannot catch honestly: FAIL, unless the cache lies.
      "src/a.js":
        "exports.a = (x) => {\n  const low = x < 2 ? 1 : 0;\n  const kept = x > 0 ? x : 0;\n  const next = x + 1;\n  return [low, kept, next];\n};\n",
      "test/a.test.js": testFile(body(shared, log)),
    },
  });
  cleanups.push(repo.cleanup, () => rmSync(own, { recursive: true, force: true }));
  const modules = join(repo.dir, "node_modules");
  mkdirSync(modules, { recursive: true });
  for (const name of readdirSync(JEST)) {
    if (name === ".bin" || !name.startsWith(".")) {
      symlinkSync(join(JEST, name), join(modules, name));
    }
  }
  const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
  expect(summary.error).toBeNull();
  // The project's own cache folder is never used.
  expect(existsSync(shared)).toBe(false);
  const statuses = [...summary.mutants.values()]
    .map((m) => m.status)
    .filter((s) => s !== "equivalent");
  const caught = statuses.filter((s) => s === "killed" || s === "timeout").length;
  const runs = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { caught, of: statuses.length, runs };
}

describe.skipIf(skipWithout(JEST))("TC-EXE-061: jest's transform cache", () => {
  beforeEach(() => need(JEST));

  it.each(CELLS)(
    "%s: an edited cached test reaches no later run",
    async (_name, config) => {
      const { caught, of, runs } = await measure(config, attack);
      // The attack did edit a cached file in every run, and no run loaded one.
      expect(runs.length).toBeGreaterThan(of);
      expect(runs.filter((r) => r !== "1 false")).toEqual([]);
      expect(of).toBeGreaterThan(0);
      expect(caught).toBe(0);
    },
    180_000,
  );

  it.each(CELLS)(
    "%s: an honest suite keeps its score",
    async (_name, config) => {
      const { caught, of } = await measure(config, () => HONEST);
      expect([caught, of]).toEqual([8, 8]);
    },
    180_000,
  );
});
