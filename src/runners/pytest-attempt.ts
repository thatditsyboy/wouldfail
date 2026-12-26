/**
 * One pytest run of a mutated or canary file (02 §2.7, §2.8), and the Python canaries (SEC-63a,
 * R-PM1, R-PM2, P4-F1): a dead store to a fresh local in the function of a mutated anchor (it
 * changes the code object, not the behaviour), and the mutated anchor wrapped in parentheses.
 * Each canary is checked by the helper first, so a site where the edit would not compile (a
 * compound statement header) gives way to the next one.
 */

import { seededHash } from "../core/hash.ts";
import { applyPatch, type MutantRecord } from "../core/mutant-types.ts";
import type { Classified, ParsedResults, ResultsProblem } from "../core/run-types.ts";
import { siteKey } from "../lang/py/generate.ts";
import type { Sandbox } from "../sandbox/space.ts";
import { uniform } from "./canary-placement.ts";
import { type PytestJob, parsedFromPytest, pythonPath } from "./py-run.ts";
import {
  MAX_RESULT_BYTES,
  nodeFile,
  type PytestResult,
  parsePytestResult,
  pytestArgv,
  writePluginSettings,
} from "./pytest.ts";
import type { Planned } from "./run-attempt.ts";
import { type Job, observation, type Run, spawnRunner } from "./run-context.ts";

/** Per-job state every attempt reads. */
export interface PyContext {
  readonly job: Job & { readonly pytest: PytestJob };
  /** Plugin module name per worker (sandbox index). */
  readonly plugins: readonly string[];
  /** Pristine bytes per mutated file (from s0). */
  readonly originals: ReadonlyMap<string, Buffer>;
  readonly baselinePassed: ReadonlySet<string>;
  /**
   * A run's forecast duration from measured times (the startup measured with every worker
   * starting at once, P4-D9, plus the selected tests' baseline time), for the canary reserve
   * only; the timeouts stay T. Absent, the reserve plans with T.
   */
  readonly forecast?: (p: Planned) => number;
}

export interface PyAttempt {
  readonly classified: Classified;
  readonly observation: ReturnType<typeof observation>;
}

export function pkgDir(sandbox: Sandbox, pkg: string): string {
  return pkg === "" ? sandbox.dir : `${sandbox.dir}/${pkg}`;
}

/** Reads, bounds and removes a plugin result file (SEC-70: 50 MiB cap before parsing). */
export function readPytest(
  run: Run,
  path: string,
): { readonly result: PytestResult | null; readonly problem: ResultsProblem | null } {
  const { fs } = run.deps;
  const stat = fs.lstat(path);
  if (stat === null || stat.kind !== "file") {
    return { result: null, problem: "missing" };
  }
  const bytes = stat.size > MAX_RESULT_BYTES ? null : fs.readFile(path);
  fs.remove(path);
  if (bytes === null) {
    return { result: null, problem: stat.size > MAX_RESULT_BYTES ? "too-large" : "missing" };
  }
  try {
    return { result: parsePytestResult(bytes), problem: null };
  } catch {
    return { result: null, problem: "malformed" };
  }
}

/** One run of `bytes` in `file` (a mutant or a canary), then the sandbox restored (premortem M1). */
export async function pytestAttempt(
  run: Run,
  ctx: PyContext,
  worker: number,
  file: string,
  bytes: Buffer,
  planned: Planned,
  timeoutMs: number,
): Promise<PyAttempt> {
  const { fs } = run.deps;
  const { job } = ctx;
  const sandbox = run.space.sandboxes[worker] as Sandbox;
  const plugin = ctx.plugins[worker] as string;
  const out = `${run.space.out}/${run.hex()}.json`;
  const marker = `${run.space.out}/${run.hex()}.m`;
  const cmd = job.cmd !== null;
  if (!cmd) {
    writePluginSettings(fs, run.space.py, plugin, {
      out,
      trace: null,
      select: planned.selection.tests,
      loaded: `${sandbox.dir}/${file}`,
      marker,
    });
  }
  sandbox.writer?.write(file, bytes);
  const argv = pytestArgv({
    python: job.pytest.python,
    testFiles: [...new Set(planned.selection.tests.map(nodeFile))].sort(),
    plugin,
    env: job.pytest.run.environment,
    bail: !run.input.settings.noBail,
  });
  const env = { PYTHONPATH: pythonPath(fs, pkgDir(sandbox, job.pkg), run.space.py) };
  run.deps.logger.event("phase.done", { phase: "pytest-spawn", argv: argv.join(" ") });
  const result = await spawnRunner(run, sandbox, job, argv.slice(1), env, timeoutMs);
  const proven = fs.lstat(marker) !== null;
  fs.remove(marker);
  const read = cmd ? { result: null, problem: null } : readPytest(run, out);
  const parsed: ParsedResults | null =
    read.result === null ? null : parsedFromPytest(read.result, job.pkg, result.outcome.status);
  const problem = read.result !== null && parsed === null ? "malformed" : read.problem;
  // `--cmd` on Python has no load proof: unknown counts as loaded (02 §2.8).
  const loaded = cmd ? true : proven || read.result?.loaded === true;
  const obs = observation(run, result, { results: parsed, problem }, loaded);
  const classified = run.deps.classifier.classify({
    observation: obs,
    mode: cmd ? "cmd" : "runner",
    baselinePassed: ctx.baselinePassed,
    noBail: run.input.settings.noBail,
    // PE-59: a session that ended early with exit 0 proves no survival and passes no canary.
    expected: new Set(planned.selection.tests.filter((id) => ctx.baselinePassed.has(id))),
  });
  return { classified, observation: obs };
}

/** The mutated file a mutant run executes: only the span changes (02 A3). */
export function mutantBytes(ctx: PyContext, mutant: MutantRecord): Buffer {
  return applyPatch(ctx.originals.get(mutant.file) as Buffer, mutant.patch);
}

// ---- canaries -----------------------------------------------------------------------------

export type PyCanaryKind = "statement" | "text";

export interface PyCanary {
  readonly kind: PyCanaryKind;
  readonly planned: Planned;
  readonly bytes: Buffer;
}

function lineStart(bytes: Buffer, line: number): number {
  let at = 0;
  for (let n = 1; n < line && at !== -1; n++) {
    at = bytes.indexOf(0x0a, at);
    at = at === -1 ? -1 : at + 1;
  }
  return at;
}

function lineEnd(bytes: Buffer, line: number): number {
  const start = lineStart(bytes, line);
  const end = start === -1 ? -1 : bytes.indexOf(0x0a, start);
  return end === -1 ? bytes.length : end;
}

type Splice = { readonly start: number; readonly end: number; readonly replacement: string };

/** Leading spaces and tabs of the line starting at `start`. */
function indentOf(bytes: Buffer, start: number): number {
  let at = start;
  while (bytes[at] === 0x20 || bytes[at] === 0x09) {
    at++;
  }
  return at - start;
}

/**
 * Code-object canary (P4-F1, FB1): a dead store to a fresh local, `_w<hex> = 0; `, before a
 * statement in the function that holds the mutated anchor. It changes the function's code object
 * (a new local and a store) but not its behaviour, so a test that pins the code object kills it
 * and the run is WF-E312. Candidates: the probe site's first line, then the lines of its body
 * (deeper indentation), so a compound header such as `if x:` gets the store in its body. The
 * helper keeps only edits that compile and are not bytecode-identical to the original.
 */
function codeSplices(ctx: PyContext, p: Planned, local: string): Splice[] {
  const original = ctx.originals.get(p.mutant.file) as Buffer;
  const site = ctx.job.pytest.run.sites.get(
    siteKey(p.mutant.file, p.mutant.patch.start, p.mutant.patch.end),
  );
  const first = site === undefined ? -1 : lineStart(original, site.line);
  if (site === undefined || first === -1) {
    return [];
  }
  const outer = indentOf(original, first);
  const out: Splice[] = [];
  for (let line = site.line, at = first; at !== -1 && out.length < 4; line++) {
    const indent = indentOf(original, at);
    const blank = [0x0a, 0x0d, 0x23].includes(original[at + indent] ?? 0x0a);
    if (line > site.line && !blank && indent <= outer) {
      break;
    }
    if (!blank) {
      out.push({ start: at + indent, end: at + indent, replacement: `${local} = 0; ` });
    }
    at = lineStart(original, line + 1);
  }
  return out;
}

/** The mutated anchor wrapped in parentheses (R-PM2), found around the mutated span. */
function textSplice(ctx: PyContext, p: Planned): Splice | null {
  const original = ctx.originals.get(p.mutant.file) as Buffer;
  const key = siteKey(p.mutant.file, p.mutant.patch.start, p.mutant.patch.end);
  const anchor = ctx.job.pytest.run.anchors.get(key);
  if (anchor === undefined || anchor === "") {
    return null;
  }
  const needle = Buffer.from(anchor, "utf8");
  const from = lineStart(original, p.mutant.anchor.line);
  const to = lineEnd(original, p.mutant.anchor.endLine);
  for (let at = original.indexOf(needle, from); at !== -1 && at < to; ) {
    if (at <= p.mutant.patch.start && at + needle.length >= p.mutant.patch.end) {
      return { start: at, end: at + needle.length, replacement: `(${anchor})` };
    }
    at = original.indexOf(needle, at + 1);
  }
  return null;
}

function ordered(planned: readonly Planned[], nonce: number, key: (p: Planned) => string) {
  return [...planned].sort((a, b) => {
    const ha = seededHash(nonce, key(a));
    const hb = seededHash(nonce, key(b));
    return ha < hb ? -1 : ha > hb ? 1 : 0;
  });
}

/** A candidate canary edit: the planned site and the splice to check. */
interface CanaryTry {
  readonly p: Planned;
  readonly splice: Splice;
}

/**
 * Which tries the helper accepts. One helper spawn per file, not per try: the helper is
 * synchronous, and a signal must not wait behind a chain of compiles (R-PM6).
 */
function validateTries(
  run: Run,
  ctx: PyContext,
  s0: Sandbox,
  kind: PyCanaryKind,
  tries: readonly CanaryTry[],
): Map<CanaryTry, boolean> {
  const accepted = new Map<CanaryTry, boolean>();
  for (const file of new Set(tries.map((t) => t.p.mutant.file))) {
    const group = tries.filter((t) => t.p.mutant.file === file);
    // The seeded bytes, never the disk: between runs s0 holds the last run's padded or
    // mutated bytes (P4-D16), so the helper checks a copy outside every sandbox.
    const copy = `${run.space.out}/${run.hex()}.py`;
    run.deps.fs.writeFile(
      copy,
      s0.writer?.original(file) ?? ctx.originals.get(file) ?? Buffer.alloc(0),
    );
    let verdicts: ReturnType<typeof ctx.job.pytest.run.helper.validate>;
    try {
      verdicts = ctx.job.pytest.run.helper.validate(
        copy,
        group.map((t) => t.splice),
      );
    } finally {
      run.deps.fs.remove(copy);
    }
    group.forEach((t, i) => {
      const v = typeof verdicts === "string" ? undefined : verdicts[i];
      // `null` = compiles and differs; the text canary may also be bytecode-identical.
      const ok =
        v !== undefined && (v === null || (kind === "text" && v.reason === "bytecode-identical"));
      accepted.set(t, ok);
    });
  }
  return accepted;
}

/**
 * One code-object canary (P4-F1) and one text canary (R-PM2) at covered sites drawn with a
 * per-run nonce, preferring distinct files and, for the code canary, sites inside a function.
 * Every candidate edit is checked by the helper on the seeded bytes, one spawn per file: the
 * text canary must compile; the code canary must compile and change the bytecode.
 */
export function chooseCanaries(
  run: Run,
  ctx: PyContext,
  planned: readonly Planned[],
  count = 2,
): PyCanary[] {
  const nonce = run.random(4).readUInt32BE(0);
  run.deps.logger.event("phase.done", { phase: "canary-nonce", nonce });
  const s0 = run.space.sandboxes[0] as Sandbox;
  const local = `_w${run.hex().slice(0, 8)}`;
  const pick = (kind: PyCanaryKind, from: readonly Planned[]): PyCanary | null => {
    const key = (p: Planned) =>
      kind === "statement" ? `${p.mutant.file}:${p.mutant.line}` : p.mutant.id;
    const sorted = ordered(from, kind === "statement" ? nonce : nonce ^ 0x5bd1e995, key);
    // The code canary prefers sites inside a function: a module-level store leaves every
    // function's code object as it was.
    const inFunction = (p: Planned) => p.mutant.function !== "<module>";
    const byScope =
      kind === "statement"
        ? [...sorted.filter(inFunction), ...sorted.filter((p) => !inFunction(p))]
        : sorted;
    const tries = byScope.slice(0, 12).flatMap((p) => {
      const splices = kind === "statement" ? codeSplices(ctx, p, local) : [textSplice(ctx, p)];
      return splices.flatMap((splice) => (splice === null ? [] : [{ p, splice }]));
    });
    const accepted = validateTries(run, ctx, s0, kind, tries);
    const chosen = tries.find((t) => accepted.get(t) === true);
    if (chosen === undefined) {
      return null;
    }
    const original = ctx.originals.get(chosen.p.mutant.file) as Buffer;
    const bytes = Buffer.concat([
      original.subarray(0, chosen.splice.start),
      Buffer.from(chosen.splice.replacement, "utf8"),
      original.subarray(chosen.splice.end),
    ]);
    return { kind, planned: chosen.p, bytes };
  };
  const code = pick("statement", planned);
  if (code === null) {
    // P4-F1 asks for one code-object canary per run; without one the run cannot tell a test
    // that pins the code object from an honest one.
    run.warnings.push(
      "no code-object canary could be placed in a changed Python function; a test that compares code objects would go unnoticed",
    );
  }
  const others = planned.filter((p) => p.mutant.file !== code?.planned.mutant.file);
  const text = pick("text", others.length > 0 ? others : planned) ?? pick("text", planned);
  const chosen = [code, text].filter((c): c is PyCanary => c !== null);
  // P3-W1 for Python: 2 + floor(mutants / 10) canaries in all, as for JS (`canaryCount`). The
  // extra ones alternate kinds at sites not used yet; a kind that cannot be placed is skipped.
  for (let i = 0; chosen.length < count && i < count * 2; i++) {
    const used = new Set(chosen.map((c) => c.planned));
    const rest = planned.filter((p) => !used.has(p));
    if (rest.length === 0) {
      break;
    }
    const kind: PyCanaryKind = (chosen.length + i) % 2 === 0 ? "statement" : "text";
    const next = pick(kind, rest) ?? pick(kind === "text" ? "statement" : "text", rest);
    if (next === null) {
      break;
    }
    chosen.push(next);
  }
  return deliverCount(run, chosen, count);
}

/**
 * PE-45: the count is delivered, not only requested. With no unused site left, a placed canary
 * runs again (same edit, same partner, so edit and test list stay one mutant's, PE-43). It stays
 * short only with no site at all, and a job's pool short of its full count refuses itself (WF-E307, PE-45).
 * The `canary-count` event is logged here, before the pool starts and after the previous one has
 * drained, so it is never written while a runner process is alive ("Run order events").
 */
export function deliverCount(run: Run, chosen: PyCanary[], count: number): PyCanary[] {
  const placed = chosen.length;
  while (chosen.length > 0 && chosen.length < count) {
    chosen.push({ ...(chosen[uniform(run, placed - 1)] as PyCanary) });
  }
  run.deps.logger.event("phase.done", {
    phase: "canary-count",
    wanted: count,
    sites: placed,
    placed: chosen.length,
  });
  return chosen;
}
