/**
 * The JS side of one package run: probe planning, instrumentation of the fused baseline, the
 * mutated and canary files with their load marker, command lines and result reading.
 */
import type { MutantRecord } from "../core/mutant-types.ts";
import { applyPatch } from "../core/mutant-types.ts";
import type { FsPort } from "../core/ports.ts";
import type { ParsedResults, ResultsProblem } from "../core/run-types.ts";
import {
  analyzeForProbes,
  instrumentFile,
  type ProbeNames,
  statementCanary,
  textOffsetOf,
  withLoadMarker,
} from "../lang/js/probe.ts";
import { type CanaryAnchor, textCanaryText } from "../lang/js/text-canary.ts";
import type { ResolvedRunner } from "./detect.ts";
import { baselineArgv, type JsArgvInput, mutantArgv } from "./js-argv.ts";
import { parseJsResults } from "./js-results.ts";

/** One instrumentable file: its pristine bytes, header position and sites. */
export interface ProbedFile {
  readonly path: string;
  readonly original: Buffer;
  readonly headerAt: number;
  /** Site offset → probe id. */
  readonly sites: ReadonlyMap<number, number>;
}

export interface ProbePlanResult {
  readonly files: ReadonlyMap<string, ProbedFile>;
  /** Mutant id → probe id (absent: the file could not be analysed). */
  readonly siteOf: ReadonlyMap<string, number>;
  /** Probe id → (file, site offset). */
  readonly sites: ReadonlyMap<number, { readonly file: string; readonly offset: number }>;
}

/**
 * Assigns probe ids by (file, offset) in path order (02 §2.6). `read` returns a file's pristine
 * sandbox bytes.
 */
export function planProbes(
  mutants: readonly MutantRecord[],
  read: (path: string) => Buffer | null,
): ProbePlanResult {
  const byFile = new Map<string, MutantRecord[]>();
  for (const mutant of mutants) {
    const list = byFile.get(mutant.file) ?? [];
    list.push(mutant);
    byFile.set(mutant.file, list);
  }
  const files = new Map<string, ProbedFile>();
  const siteOf = new Map<string, number>();
  const sites = new Map<number, { file: string; offset: number }>();
  let next = 1;
  for (const path of [...byFile.keys()].sort()) {
    const list = byFile.get(path) ?? [];
    const original = read(path);
    if (original === null) {
      continue;
    }
    const offsets = list.map((m) => textOffsetOf(original, m.patch.start));
    const analysis = analyzeForProbes(path, original, offsets);
    if (analysis === null) {
      continue;
    }
    const fileSites = new Map<number, number>();
    for (const offset of [...new Set(analysis.sites.filter((s): s is number => s !== null))].sort(
      (a, b) => a - b,
    )) {
      fileSites.set(offset, next);
      sites.set(next, { file: path, offset });
      next++;
    }
    list.forEach((mutant, i) => {
      const site = analysis.sites[i];
      const id = site === null || site === undefined ? undefined : fileSites.get(site);
      if (id !== undefined) {
        siteOf.set(mutant.id, id);
      }
    });
    files.set(path, { path, original, headerAt: analysis.headerAt, sites: fileSites });
  }
  return { files, siteOf, sites };
}

/** Instrumented bytes for every probed file (baseline run 1). */
export function instrumentedFiles(plan: ProbePlanResult, names: ProbeNames): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const file of plan.files.values()) {
    out.set(
      file.path,
      instrumentFile(
        file.original,
        { path: file.path, headerAt: file.headerAt, sites: file.sites },
        names,
      ),
    );
  }
  return out;
}

/** The mutated file a mutant run executes, with its load marker. */
export function mutatedBytes(file: ProbedFile, mutant: MutantRecord, markerEnv: string): Buffer {
  return withLoadMarker(
    applyPatch(file.original, mutant.patch),
    file.path,
    file.headerAt,
    markerEnv,
  );
}

export type CanaryKind = "statement" | "text";

/** A statement canary's file: `void 0;` at a probe site, plus the load marker (R-PM1). */
export function statementCanaryBytes(file: ProbedFile, site: number, markerEnv: string): Buffer {
  return withLoadMarker(statementCanary(file.original, site), file.path, file.headerAt, markerEnv);
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * A text canary's file (R-PM2 as ruled in PLAN §3.6.21, P3-W2): a transpile-surviving,
 * behaviour-preserving edit at every mutated anchor, plus the load marker. Null when no anchor of
 * the file has an edit the rules allow.
 */
export function textCanaryBytes(
  file: ProbedFile,
  anchors: readonly CanaryAnchor[],
  wrap: boolean,
  markerEnv: string,
): Buffer | null {
  const bom = file.original.subarray(0, 3).equals(BOM) ? BOM : Buffer.alloc(0);
  const text = file.original.subarray(bom.length).toString("utf8");
  const edited = textCanaryText(file.path, text, anchors, { wrap });
  if (edited === null || edited.edited === 0) {
    return null;
  }
  const bytes = Buffer.concat([bom, Buffer.from(edited.text, "utf8")]);
  return withLoadMarker(bytes, file.path, file.headerAt, markerEnv);
}

export function jsBaselineArgv(
  argv: JsArgvInput,
  sources: readonly string[],
  workers: number,
): string[] {
  return baselineArgv(argv, sources, workers);
}

export function jsMutantArgv(argv: JsArgvInput, tests: readonly string[], bail: boolean): string[] {
  return mutantArgv(argv, tests, bail);
}

export function argvInput(
  resolved: ResolvedRunner,
  outputFile: string,
  cacheDir: string,
  sequencer: string,
  moduleCache: JsArgvInput["moduleCache"],
): JsArgvInput {
  return {
    runner: resolved.runner,
    entry: resolved.entry,
    version: resolved.version,
    outputFile,
    cacheDir,
    sequencer,
    moduleCache,
  };
}

/** Reads and removes a results file. */
export function readResults(
  fs: FsPort,
  path: string,
  roots: readonly string[],
): { readonly results: ParsedResults | null; readonly problem: ResultsProblem | null } {
  const stat = fs.lstat(path);
  if (stat === null || stat.kind !== "file") {
    return { results: null, problem: "missing" };
  }
  if (stat.size > 50 * 1024 * 1024) {
    fs.remove(path);
    return { results: null, problem: "too-large" };
  }
  const bytes = fs.readFile(path);
  fs.remove(path);
  if (bytes === null) {
    return { results: null, problem: "missing" };
  }
  const parsed = parseJsResults(bytes, roots);
  return parsed.kind === "ok"
    ? { results: parsed.results, problem: null }
    : { results: null, problem: parsed.kind };
}
