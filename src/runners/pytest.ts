/**
 * pytest adapter pieces that need no sandbox (02 §2.6, §2.7, §2.8, §2.9): argv, plugin staging,
 * result parsing, probe-based selection and the decision-table rows a pytest run decides.
 * Process spawning, timeouts and the sandbox writer belong to exec/ and sandbox/ (Phase 3); they
 * call these functions.
 */
import { WouldfailError } from "../core/errors.ts";
import type { FsPort } from "../core/ports.ts";
import type { PythonEnvironment } from "../lang/py/interpreter.ts";

/** 02 §2.9.2: runner JSON above this is refused before parsing. */
export const MAX_RESULT_BYTES = 50 * 1024 * 1024;

// ---- argv (TC-SEL-016, pytest column) ----------------------------------------------------

export interface PytestArgvInput {
  readonly python: string;
  /** Test files, in node-ID order (02 §4.1). */
  readonly testFiles: readonly string[];
  /** The staged plugin's random module name. */
  readonly plugin: string;
  readonly env: Pick<PythonEnvironment, "xdist" | "cov" | "randomly">;
  /** Per-mutant runs stop at the first failure (`-x`); the fused baseline runs everything. */
  readonly bail: boolean;
}

/** `<py> -m pytest <files…> [-x] -q -p no:cacheprovider -p <plugin> [-n0] [--no-cov] [-p no:randomly]`. */
export function pytestArgv(input: PytestArgvInput): readonly string[] {
  return [
    input.python,
    "-m",
    "pytest",
    // Review m5: a root file named `-x.py` must never read as an option.
    ...input.testFiles.map((file) => (file.startsWith("-") ? `./${file}` : file)),
    ...(input.bail ? ["-x"] : []),
    "-q",
    "-p",
    "no:cacheprovider",
    "-p",
    input.plugin,
    ...(input.env.xdist ? ["-n0"] : []),
    ...(input.env.cov ? ["--no-cov"] : []),
    ...(input.env.randomly ? ["-p", "no:randomly"] : []),
  ];
}

/**
 * Env additions for every pytest run (review m7, S9): no bytecode is written, and the pycache
 * prefix is a fresh empty directory per run, so no stale `.pyc` can exist whatever the mtimes.
 * Phase 3's env module merges these into the child allowlist.
 */
export function pytestRunEnv(freshPycachePrefix: string): Readonly<Record<string, string>> {
  return { PYTHONDONTWRITEBYTECODE: "1", PYTHONPYCACHEPREFIX: freshPycachePrefix };
}

// ---- plugin staging (AI T12, TC-SEL-023) --------------------------------------------------

export interface PluginSettings {
  /** Absolute path the plugin writes its results to. */
  readonly out: string;
  /** Probe mode: absolute target file → site lines. */
  readonly trace: ReadonlyMap<string, readonly number[]> | null;
  /** Node IDs to run; null runs every collected item. */
  readonly select: readonly string[] | null;
  /** Absolute path of the mutated file whose load is proven, or null. */
  readonly loaded: string | null;
  /** Absolute path the plugin writes as soon as the load is proven (survives a crash). */
  readonly marker: string | null;
}

/** A neutral, importable module name: a letter, then random hex. Never names the tool. */
export function pluginModuleName(random: () => string): string {
  const name = `m${random()}`;
  if (!/^m[0-9a-f]{8,32}$/.test(name)) {
    throw new WouldfailError("WF-E401", "plugin module name must be random hex");
  }
  return name;
}

/**
 * Copies the plugin to `<dir>/<name>.py` and writes its settings to `<dir>/<name>.json` (the
 * sidecar the plugin reads, so no env var or argv token carries the tool's name).
 */
export function stagePlugin(
  fs: FsPort,
  pluginSource: Buffer,
  dir: string,
  name: string,
  settings: PluginSettings,
): { readonly module: string; readonly path: string } {
  fs.mkdirp(dir);
  const path = `${dir}/${name}.py`;
  fs.writeFile(path, pluginSource);
  writePluginSettings(fs, dir, name, settings);
  return { module: name, path };
}

/** Rewrites only the settings (per-mutant runs reuse a worker's staged plugin). */
export function writePluginSettings(
  fs: FsPort,
  dir: string,
  name: string,
  s: PluginSettings,
): void {
  const json = {
    out: s.out,
    trace: s.trace === null ? null : Object.fromEntries([...s.trace].map(([f, l]) => [f, [...l]])),
    select: s.select === null ? null : [...s.select],
    loaded: s.loaded,
    marker: s.marker,
  };
  const tmp = `${dir}/.${name}.json.tmp`;
  fs.writeFile(tmp, JSON.stringify(json));
  fs.rename(tmp, `${dir}/${name}.json`);
}

// ---- results (02 §2.9.2) ------------------------------------------------------------------

export type PytestOutcomeKind = "passed" | "failed" | "error" | "skipped" | "xfailed" | "xpassed";

export interface PytestOutcome {
  readonly nodeid: string;
  readonly outcome: PytestOutcomeKind;
  readonly durationMs: number;
  readonly message: string | null;
}

export interface HitOwners {
  readonly tests: readonly string[];
  readonly collectors: readonly string[];
  readonly unattributed: boolean;
}

export interface PytestResult {
  readonly collected: number;
  readonly items: readonly string[];
  /** In execution order: the first failure is `killedBy` (02 §2.8). */
  readonly outcomes: readonly PytestOutcome[];
  readonly loaded: boolean | null;
  readonly exitstatus: number;
  /** Absolute file → line → owners. Maps, never plain objects, for path keys (SEC-70). */
  readonly hits: ReadonlyMap<string, ReadonlyMap<number, HitOwners>> | null;
}

const OUTCOMES: readonly PytestOutcomeKind[] = [
  "passed",
  "failed",
  "error",
  "skipped",
  "xfailed",
  "xpassed",
];

function invalid(what: string): never {
  throw new WouldfailError("WF-E401", `the pytest plugin wrote an invalid result: ${what}`);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(what);
  }
  return value as Record<string, unknown>;
}

function stringList(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    invalid(what);
  }
  return value as string[];
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalid(what);
  }
  return value;
}

function parseHits(value: unknown): Map<string, Map<number, HitOwners>> {
  const out = new Map<string, Map<number, HitOwners>>();
  for (const [file, lines] of Object.entries(record(value, "hits"))) {
    const byLine = new Map<number, HitOwners>();
    for (const [line, raw] of Object.entries(record(lines, "hits lines"))) {
      if (!/^[1-9]\d*$/.test(line)) {
        invalid("hit line");
      }
      const o = record(raw, "hit");
      if (typeof o["unattributed"] !== "boolean") {
        invalid("hit unattributed");
      }
      byLine.set(Number(line), {
        tests: stringList(o["tests"], "hit tests"),
        collectors: stringList(o["collectors"], "hit collectors"),
        unattributed: o["unattributed"],
      });
    }
    out.set(file, byLine);
  }
  return out;
}

export function parsePytestResult(bytes: Buffer): PytestResult {
  if (bytes.length > MAX_RESULT_BYTES) {
    invalid("larger than 50 MiB");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    invalid("not JSON");
  }
  const o = record(raw, "result");
  if (o["version"] !== 1) {
    invalid("version");
  }
  const outcomes = (Array.isArray(o["outcomes"]) ? o["outcomes"] : invalid("outcomes")).map(
    (v, i) => {
      const x = record(v, `outcomes[${i}]`);
      const kind = x["outcome"];
      const message = x["message"];
      if (typeof x["nodeid"] !== "string" || !OUTCOMES.includes(kind as PytestOutcomeKind)) {
        invalid(`outcomes[${i}]`);
      }
      if (message !== null && typeof message !== "string") {
        invalid(`outcomes[${i}].message`);
      }
      return {
        nodeid: x["nodeid"],
        outcome: kind as PytestOutcomeKind,
        durationMs: count(x["durationMs"], "durationMs"),
        message,
      };
    },
  );
  const loaded = o["loaded"];
  if (loaded !== null && typeof loaded !== "boolean") {
    invalid("loaded");
  }
  const exitstatus = o["exitstatus"];
  if (typeof exitstatus !== "number" || !Number.isSafeInteger(exitstatus)) {
    invalid("exitstatus");
  }
  return {
    collected: count(o["collected"], "collected"),
    items: stringList(o["items"], "items"),
    outcomes,
    loaded,
    exitstatus,
    hits: o["hits"] === null ? null : parseHits(o["hits"]),
  };
}

// ---- selection from the probe (02 §2.6 stage 2) -------------------------------------------

export interface SiteRef {
  /** Absolute path of the traced file (as given to the plugin). */
  readonly file: string;
  readonly line: number;
  readonly endLine: number;
}

/** The test file of a node ID (`tests/test_a.py::T::t[1]` → `tests/test_a.py`). */
export function nodeFile(nodeid: string): string {
  const i = nodeid.indexOf("::");
  return i < 0 ? nodeid : nodeid.slice(0, i);
}

/**
 * Node IDs to run for one mutant: every test that hit a line of its site. A hit while a module
 * was being collected (module-level code) or before any collector started (a root conftest)
 * proves the line runs at import, which every importing test depends on, so it selects every
 * collected test in the static candidate files (a superset; correctness never needs precision).
 * Empty → `uncovered`, reason `not-reached`.
 */
export function selectTests(
  site: SiteRef,
  result: Pick<PytestResult, "hits" | "items">,
  candidateFiles: ReadonlySet<string>,
): string[] {
  const lines = result.hits?.get(site.file);
  const picked = new Set<string>();
  let atImport = false;
  for (let line = site.line; line <= site.endLine; line++) {
    const owners = lines?.get(line);
    if (owners === undefined) {
      continue;
    }
    for (const test of owners.tests) {
      picked.add(test);
    }
    atImport ||= owners.unattributed || owners.collectors.length > 0;
  }
  if (atImport) {
    for (const item of result.items) {
      if (candidateFiles.has(nodeFile(item))) {
        picked.add(item);
      }
    }
  }
  return [...picked].sort();
}
