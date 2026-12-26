/**
 * vitest's module cache is off in every run (PE-31, WF-E331).
 *
 * vitest can keep transformed modules on disk (`fsModuleCache`: a switch in 4.0.11 and later, on by
 * default in 5). A test that edits its own cached module changes what a later run loads: a suite
 * without a single expected value can then pass every break as caught. The command line (js-argv.ts)
 * turns the cache off before vitest looks at any, but vitest 4 lets a project's own setting win, and
 * in both versions so does a plugin; and vitest has fixed its switch before any reporter runs.
 *
 * vitest asks its cache object for a path only when that switch is on. So the reporter below takes
 * that call over and answers: do not cache. It holds for every project of the run, also one resolved
 * later, whatever a plugin set. The call is vitest's own (`getMemoryCachePath`), pinned in
 * test/contract/vitest-cache-call.test.ts, so every run must leave a record that it was taken over,
 * at the start and still at the end. No record is WF-E331, never a score.
 *
 * Whether a vitest has the cache at all is read from the installed package's code: one that does not
 * name the setting has none and owes no record. A vitest newer than the newest read here always owes
 * one, because the setting could have a new name; with the record it is measured like any other.
 *
 * Every run gets its own copy of the reporter, named after its random results file, written just
 * before the run and removed after it. It lies in the control root, never in the project, under a
 * folder named `node_modules`, so that vitest imports it natively. It prints nothing and changes
 * only what vitest holds in memory.
 */
import { basename, dirname } from "node:path";
import { CACHE_RECORD_LOST } from "../core/cache-record.ts";
import type { Logger } from "../core/log.ts";
import type { FsPort, TreeFs } from "../core/ports.ts";
import { parseVersion, type ResolvedRunner } from "./detect.ts";
import { stop } from "./run-context.ts";
import type { RunOneResult } from "./run-one.ts";

/** This run's reporter file, from its results file. */
export const cacheOffPath = (outputFile: string): string =>
  `${dirname(outputFile)}/node_modules/${basename(outputFile)}.cache.mjs`;

const recordPathOf = (outputFile: string) => `${cacheOffPath(outputFile)}.ok`;

/** The newest vitest whose code was read for this; test/contract/vitest-cache-call.test.ts keeps it. */
export const NEWEST_READ = [5, 1, 2] as const;

/** What is known of the installed vitest's module cache. */
interface ModuleCache {
  /** Its code names the setting, so it takes the command-line flags. */
  readonly named: boolean;
  /** Newer than any vitest read here, or of an unreadable version: the setting may have a new name. */
  readonly newer: boolean;
  /** Every run owes the record. Not for a vitest read here whose code has no such cache. */
  readonly owed: boolean;
}
const seen = new WeakMap<ResolvedRunner, ModuleCache>();

/** Null for any runner but vitest. */
export function moduleCacheOf(
  fs: Pick<TreeFs, "readdir" | "readFile">,
  resolved: ResolvedRunner | null,
): ModuleCache | null {
  if (resolved?.runner !== "vitest") {
    return null;
  }
  const before = seen.get(resolved);
  if (before !== undefined) {
    return before;
  }
  const dist = `${dirname(resolved.entry)}/dist`;
  const files = [dist, `${dist}/chunks`].flatMap((dir) =>
    fs
      .readdir(dir)
      .filter((n) => /\.m?js$/.test(n))
      .map((n) => `${dir}/${n}`),
  );
  const named = files.some((f) => fs.readFile(f)?.includes("fsModuleCache"));
  const newer = isNewer(resolved.version);
  const cache = { named, newer, owed: named || newer || files.length === 0 };
  seen.set(resolved, cache);
  return cache;
}

function isNewer(version: string): boolean {
  const parsed = parseVersion(version);
  if (parsed === null) {
    return true;
  }
  const at = NEWEST_READ.findIndex((n, i) => parsed[i] !== n);
  return at !== -1 && (parsed[at] as number) > (NEWEST_READ[at] as number);
}

/** Node built-ins only. Leaves `off` or `not-off` beside itself, then what it found, as JSON. */
export const cacheOffReporter = (
  cacheDir: string,
): string => `import { renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const cacheDir = ${JSON.stringify(cacheDir)};
const settings = (config) => [config, ...(config.experimental ? [config.experimental] : [])];
/** vitest 4 and 5.0.0 keep it as \`_fsCache\`, later ones under \`cache\`. */
const cacheOf = (vitest) => vitest._fsCache ?? vitest.cache?._modules;
export default class {
  onInit(vitest) {
    this.vitest = vitest;
    this.cache = cacheOf(vitest);
    this.asked = 0;
    this.off = () => {
      this.asked++;
      return null;
    };
    for (const name of ["getMemoryCachePath", "getCacheRoot"]) {
      if (typeof this.cache?.[name] === "function") {
        this.cache[name] = this.off;
        (this.names ??= []).push(name);
      }
    }
    // vitest 5 may have opened its index of the project's folder by now, and would write to it.
    this.cache?.manifests?.clear?.();
    if (this.cache?.manifestEntries) {
      this.cache.manifestEntries = new WeakMap();
    }
    this.configs = [...new Set([vitest.config, ...this.projects().map((p) => p.config)])];
    for (const config of this.configs) {
      for (const s of settings(config)) {
        s.fsModuleCache = false;
        s.fsModuleCachePath = cacheDir;
      }
    }
    this.record();
  }
  onTestRunEnd() {
    this.record();
  }
  projects() {
    return this.vitest.projects ?? [];
  }
  record() {
    const taken =
      this.names?.[0] === "getMemoryCachePath" &&
      cacheOf(this.vitest) === this.cache &&
      !this.cache.manifests?.size &&
      this.names.every((name) => this.cache[name] === this.off);
    // Every project of the run, also one resolved since, asks the object taken over.
    const projects = this.projects().map((p) => ({
      name: String(p.config?.name ?? ""),
      taken: taken && cacheOf(p.vitest ?? this.vitest) === this.cache,
    }));
    const stuck = this.configs.some((c) => settings(c).some((s) => s.fsModuleCache !== false));
    const off = taken && !stuck && projects.every((p) => p.taken);
    const found = JSON.stringify({ taken, stuck, asked: this.asked, projects });
    // A test can find this path. Renamed over whatever it put there; if even that fails, say so.
    const path = fileURLToPath(import.meta.url) + ".ok";
    try {
      writeFileSync(path + ".new", (off ? "off" : "not-off") + "\\n" + found);
      renameSync(path + ".new", path);
    } catch {
      process.exitCode = 1;
      process.stderr.write("\\n" + ${JSON.stringify(CACHE_RECORD_LOST)} + "\\n");
    }
  }
}
`;

/** Before every run of a vitest that owes a record: a fresh reporter. */
export function stageCacheOff(
  fs: Pick<TreeFs, "mkdirp" | "writeFile" | "readdir" | "readFile">,
  resolved: ResolvedRunner | null,
  outputFile: string,
  cacheDir: string,
): void {
  if (moduleCacheOf(fs, resolved)?.owed === true) {
    const path = cacheOffPath(outputFile);
    fs.mkdirp(dirname(path));
    fs.writeFile(path, cacheOffReporter(cacheDir));
  }
}

/**
 * After every run: reads and removes the record and the reporter. A run that gave results without
 * the record that the cache was off ends the measurement, whichever run it was. Class `repo`, so a
 * test that removes the record on purpose cannot turn a failing gate into an unmeasured, green one.
 * A run without results (a broken config, a stopped run) keeps its own message.
 */
export function requireCacheOff(
  { fs, logger }: { fs: Pick<FsPort & TreeFs, "readFile" | "readdir" | "remove">; logger: Logger },
  resolved: ResolvedRunner | null,
  outputFile: string,
  hasResults: boolean,
  { outcome }: Pick<RunOneResult, "outcome">,
): void {
  const cache = moduleCacheOf(fs, resolved);
  if (resolved === null || cache?.owed !== true) {
    return;
  }
  const [state, found] = fs.readFile(recordPathOf(outputFile))?.toString("utf8").split("\n") ?? [];
  fs.remove(recordPathOf(outputFile));
  fs.remove(`${recordPathOf(outputFile)}.new`);
  fs.remove(cacheOffPath(outputFile));
  if (found !== undefined) {
    logger.event("phase.done", { phase: "vitest-module-cache", state: state ?? "", found });
  }
  // Seen while the output was read, so nothing printed after it hides it.
  if (outcome.cacheRecordLost === true) {
    notOff(resolved, cache, " (its record could not be written)");
  }
  const output = `${outcome.stdoutTail.toString("utf8")}\n${outcome.stderrTail.toString("utf8")}`;
  if (state === undefined && output.includes(basename(cacheOffPath(outputFile)))) {
    notOff(resolved, cache, " (vitest did not load wouldfail's reporter)");
  }
  if (state !== "off" && (state !== undefined || hasResults)) {
    notOff(resolved, cache, "");
  }
}

function notOff({ version }: ResolvedRunner, { newer }: ModuleCache, why: string): never {
  const known = `${NEWEST_READ.join(".")}`;
  const age = newer ? `; this vitest is newer than the ones wouldfail knows, up to ${known}` : "";
  return stop(
    "WF-E331",
    `wouldfail could not make sure that the module cache of vitest ${version} was off${why}, so a test could change what another run loads${age}; nothing was measured`,
    newer
      ? `update wouldfail; until it knows this vitest, use vitest ${known} or older for it. If your configuration or a plugin sets \`fsModuleCache\` or \`fsModuleCachePath\`, remove them first`
      : "remove `fsModuleCache` and `fsModuleCachePath` (under `experimental` in vitest 4) from the vitest configuration and its plugins, then re-run `wouldfail`",
    "repo",
    [],
  );
}
