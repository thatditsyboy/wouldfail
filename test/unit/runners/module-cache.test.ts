/** vitest's module cache is off in every run, or the run is WF-E331 (PE-31, TC-EXE-068). */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_RECORD_LOST } from "../../../src/core/cache-record.ts";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import { silentLogger } from "../../../src/core/log.ts";
import type { ResolvedRunner } from "../../../src/runners/detect.ts";
import {
  cacheOffPath,
  cacheOffReporter,
  moduleCacheOf,
  requireCacheOff,
  stageCacheOff,
} from "../../../src/runners/module-cache.ts";
import type { ExecutionStop } from "../../../src/runners/run-context.ts";

let dir: string;
let count = 0;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mc-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** An installed vitest whose code is `code`. */
function installed(version: string, code: string | null, runner = "vitest"): ResolvedRunner {
  const root = join(dir, `${runner}-${++count}`);
  nodeTreeFs.mkdirp(join(root, "dist", "chunks"));
  if (code !== null) {
    writeFileSync(join(root, "dist", "chunks", "cli.js"), code);
  }
  return { runner, entry: join(root, "vitest.mjs"), version } as ResolvedRunner;
}
const FIVE = () => installed("5.1.2", "config.fsModuleCache");

const ended = (text = "") =>
  ({
    outcome: {
      stdoutTail: Buffer.from(""),
      stderrTail: Buffer.from(text),
      cacheRecordLost: text.includes(CACHE_RECORD_LOST),
    },
  }) as Parameters<typeof requireCacheOff>[4];
const judge = (runner: ResolvedRunner | null, out: string, results: boolean, text = "") => {
  const deps = { fs: nodeTreeFs, logger: silentLogger() };
  try {
    requireCacheOff(deps, runner, out, results, ended(text));
    return null;
  } catch (error: unknown) {
    return (error as ExecutionStop).failure;
  }
};

interface Cache {
  getMemoryCachePath?: () => unknown;
  getCacheRoot?: () => unknown;
}
interface Project {
  config: Record<string, unknown>;
  vitest?: Vitest;
}
interface Vitest extends Project {
  projects?: Project[];
  _fsCache?: Cache;
  cache?: { _modules: Cache };
}
const fresh = (): Cache => ({ getMemoryCachePath: () => "/a", getCacheRoot: () => "/b" });

/** Loads the staged reporter as vitest does, runs it, and judges what it left. */
async function run(vitest: Vitest, meanwhile: () => void = () => {}, ends = true, runner = FIVE()) {
  const out = join(dir, `${++count}.json`);
  stageCacheOff(nodeTreeFs, runner, out, "/cache/0");
  const module = (await import(pathToFileURL(cacheOffPath(out)).href)) as {
    default: new () => { onInit(v: Vitest): void; onTestRunEnd(): void };
  };
  const reporter = new module.default();
  reporter.onInit(vitest);
  meanwhile();
  if (ends) {
    reporter.onTestRunEnd();
  }
  return judge(runner, out, true);
}
const STOPPED = { code: "WF-E331", errorClass: "repo" };

describe("which vitest owes a record", () => {
  const of = (version: string, code: string | null, runner = "vitest") => {
    const cache = moduleCacheOf(nodeTreeFs, installed(version, code, runner));
    return cache && [cache.named, cache.owed];
  };
  const OTHER = "a cache under another name";

  it("up to the newest one read: one whose code names the cache, whatever its version", () => {
    expect(of("5.1.2", "config.fsModuleCache")).toEqual([true, true]);
    expect(of("3.9.9", "config.fsModuleCache")).toEqual([true, true]);
    expect(of("3.0.9", "nothing of it")).toEqual([false, false]);
    expect(of("4.0.10", "nothing of it")).toEqual([false, false]);
    expect(of("5.1.2", OTHER)).toEqual([false, false]);
    expect(of("29.7.0", "fsModuleCache", "jest")).toBeNull();
    expect(moduleCacheOf(nodeTreeFs, null)).toBeNull();
  });

  it("every newer one, every version that cannot be read, and code that cannot be read", () => {
    for (const version of ["5.1.3", "5.2.0", "6.0.0", "canary"]) {
      expect(of(version, OTHER), version).toEqual([false, true]);
      expect(of(version, "config.fsModuleCache"), version).toEqual([true, true]);
    }
    expect(of("3.0.9", null)).toEqual([false, true]);
  });

  it("one that owes none gets no reporter", () => {
    const three = installed("3.0.9", "nothing of it");
    const out = join(dir, "three.json");
    stageCacheOff(nodeTreeFs, three, out, "/cache/0");
    expect(existsSync(cacheOffPath(out))).toBe(false);
    expect(judge(three, out, true)).toBeNull();
    expect(judge(null, out, true)).toBeNull();
  });

  it.each(["6.0.0", "canary"])(
    "vitest %s is measured with the record, and WF-E331 without",
    async (version) => {
      const same = installed(version, "config.fsModuleCache");
      expect(await run({ config: {}, _fsCache: fresh() }, undefined, true, same)).toBeNull();
      // The method, or the whole setting, under a new name.
      const renamed = installed(version, OTHER);
      const other = { getCachedPath: () => "/a" } as Cache;
      const failure = await run({ config: {}, _fsCache: other }, undefined, true, renamed);
      expect(failure).toMatchObject(STOPPED);
      expect(failure?.message).toContain(`vitest ${version}`);
      expect(failure?.message).toContain("newer than the ones wouldfail knows, up to 5.1.2");
      expect(failure?.hint).toContain("update wouldfail");
      expect(judge(renamed, join(dir, "none.json"), true)).toMatchObject(STOPPED);
    },
  );
});

describe("the takeover", () => {
  it("answers 'do not cache' where vitest 4, 5.0 and 5.1 keep the cache, and sets every project", async () => {
    for (const place of ["_fsCache", "cache"] as const) {
      const cache = fresh();
      const root = { fsModuleCache: true, fsModuleCachePath: "/shared" };
      const four = { experimental: { fsModuleCache: true } };
      const vitest = {
        config: root,
        projects: [{ config: root }, { config: four }],
        ...(place === "cache" ? { cache: { _modules: cache } } : { _fsCache: cache }),
      };
      expect(await run(vitest)).toBeNull();
      expect([cache.getMemoryCachePath?.(), cache.getCacheRoot?.()]).toEqual([null, null]);
      expect(root).toEqual({ fsModuleCache: false, fsModuleCachePath: "/cache/0" });
      expect(four.experimental).toMatchObject({ fsModuleCache: false });
    }
  });

  it("vitest 5's open index of the project's folder is dropped, and one that comes back is WF-E331", async () => {
    const entries = new WeakMap();
    const cache = {
      ...fresh(),
      manifests: new Map([["/shared/_manifest.json", {}]]),
      manifestEntries: entries,
    };
    expect(await run({ config: {}, cache: { _modules: cache } })).toBeNull();
    expect(cache.manifests.size).toBe(0);
    expect(cache.manifestEntries).not.toBe(entries);
    const again = () => cache.manifests.set("/shared/_manifest.json", {});
    expect(await run({ config: {}, cache: { _modules: cache } }, again)).toMatchObject(STOPPED);
  });

  it("covers a project resolved later, whatever it sets: it asks the same object", async () => {
    const vitest: Vitest = { config: {}, projects: [], _fsCache: fresh() };
    const late = { config: { fsModuleCache: true }, vitest };
    expect(await run(vitest, () => vitest.projects?.push(late))).toBeNull();
  });

  it("a later project with a cache object of its own is WF-E331", async () => {
    const vitest: Vitest = { config: {}, projects: [], _fsCache: fresh() };
    const other: Vitest = { config: {}, _fsCache: fresh() };
    const late = { config: {}, vitest: other };
    expect(await run(vitest, () => vitest.projects?.push(late))).toMatchObject(STOPPED);
  });

  it("no cache object, or no such method in it, is WF-E331", async () => {
    expect(await run({ config: {} })).toMatchObject(STOPPED);
    const renamed = { getCacheRoot: () => "/b" };
    expect(await run({ config: {}, _fsCache: renamed })).toMatchObject(STOPPED);
  });

  it("so is a method given back, a new cache object, and a switch that stays on", async () => {
    const cache = fresh();
    const back = () => Object.assign(cache, { getMemoryCachePath: () => "/a" });
    expect(await run({ config: {}, _fsCache: cache }, back)).toMatchObject(STOPPED);
    const vitest: Vitest = { config: {}, _fsCache: fresh() };
    expect(await run(vitest, () => Object.assign(vitest, { _fsCache: fresh() }))).toMatchObject(
      STOPPED,
    );
    const stuck = Object.defineProperty({}, "fsModuleCache", { get: () => true, set: () => {} });
    expect(await run({ config: stuck, _fsCache: fresh() })).toMatchObject(STOPPED);
  });

  it("a record a test forged and locked is replaced; one it cannot replace is told on stderr", async () => {
    const cache = fresh();
    const record = () => `${cacheOffPath(join(dir, `${count}.json`))}.ok`;
    const lock = () => {
      Object.assign(cache, { getMemoryCachePath: () => "/a" });
      writeFileSync(record(), "off\n{}");
      chmodSync(record(), 0o444);
    };
    expect(await run({ config: {}, _fsCache: cache }, lock)).toMatchObject(STOPPED);

    const written: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    const before = process.exitCode;
    const block = () => {
      rmSync(record());
      nodeTreeFs.mkdirp(`${record()}/in-the-way`);
    };
    let exitCode: typeof process.exitCode;
    try {
      await run({ config: {}, _fsCache: fresh() }, block);
      exitCode = process.exitCode;
    } finally {
      process.exitCode = before;
      write.mockRestore();
    }
    expect(exitCode).toBe(1);
    // Whatever record there is then, that line ends the measurement.
    const out = join(dir, "said.json");
    const runner = FIVE();
    stageCacheOff(nodeTreeFs, runner, out, "/c");
    writeFileSync(`${cacheOffPath(out)}.ok`, "off\n{}");
    expect(judge(runner, out, true, written.join(""))).toMatchObject(STOPPED);
  });

  it("a run that ends before vitest says so still has its record", async () => {
    expect(await run({ config: {}, _fsCache: fresh() }, undefined, false)).toBeNull();
  });
});

describe("the record", () => {
  it("results without one are WF-E331, a run without results keeps its own message", () => {
    const failure = judge(FIVE(), join(dir, "none.json"), true);
    expect(failure).toMatchObject(STOPPED);
    expect(failure?.message).toContain("module cache of vitest 5.1.2");
    expect(
      judge(FIVE(), join(dir, "none.json"), false, "SyntaxError in vitest.config.ts"),
    ).toBeNull();
  });

  it("a vitest that could not load the reporter says so", () => {
    const text = "Error: Failed to load custom Reporter from /o/node_modules/r.json.cache.mjs";
    const failure = judge(FIVE(), "/o/r.json", false, text);
    expect(failure).toMatchObject(STOPPED);
    expect(failure?.message).toContain("did not load wouldfail's reporter");
  });

  it("is new for every run, written over anything planted, and removed with the reporter", () => {
    const out = join(dir, "r.json");
    const runner = FIVE();
    stageCacheOff(nodeTreeFs, runner, out, "/c");
    writeFileSync(cacheOffPath(out), "planted");
    stageCacheOff(nodeTreeFs, runner, out, "/c");
    expect(readFileSync(cacheOffPath(out), "utf8")).toBe(cacheOffReporter("/c"));
    writeFileSync(`${cacheOffPath(out)}.ok`, "off\n{}");
    expect(judge(runner, out, true)).toBeNull();
    expect([cacheOffPath(out), `${cacheOffPath(out)}.ok`].map(existsSync)).toEqual([false, false]);
    // The record of one run never serves the next.
    expect(judge(runner, out, true)).toMatchObject(STOPPED);
  });
});
