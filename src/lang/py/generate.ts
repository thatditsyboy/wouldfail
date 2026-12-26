/**
 * The Python front end as the planner sees it (02 §2.4, ADR-04): candidates come from the
 * stdlib helper under the project's interpreter, with byte-exact splices in the file's own
 * encoding (N-W40-4). Compile and bytecode checks are deferred (P4-W4 M4): the planner asks for
 * them lazily while sampling, so a syntax error or a bytecode-identical mutant gives its slot to
 * the next candidate of the line (P2-W8), and helper cost follows what runs. Checks are sent in
 * small batches per file so a sampled file costs a few helper spawns, not one per mutant.
 *
 * The helper reads files by path, so each head blob is written to a run-private scratch file
 * first (the head of a range is a commit, not the working tree).
 */
import { basename } from "node:path";
import { WouldfailError } from "../../core/errors.ts";
import type {
  Candidate,
  FileCandidates,
  GenerateOptions,
  LanguageGenerator,
  Validity,
} from "../../core/mutant-types.ts";
import type { FsPort } from "../../core/ports.ts";
import type { AnalysisFailure } from "./analysis.ts";
import { decodePython } from "./decode.ts";
import { pythonDirectives } from "./directives.ts";
import type { HelperFailure, PythonHelper } from "./helper.ts";
import { type LineRange, PY_OPERATORS, type PyMutant, type PyOperator } from "./protocol.ts";

/** Candidates checked per helper spawn (the first is the one the planner asked about). */
export const VALIDATE_BATCH = 32;

/**
 * Smaller batches for large files, so one blocking check spawn stays short and a signal is not
 * held back for long (each candidate compiles the whole module, R-PM6).
 */
export function batchFor(text: string): number {
  return Math.max(4, Math.min(VALIDATE_BATCH, Math.floor(2_000_000 / Math.max(1, text.length))));
}

export type HelperPort = Pick<PythonHelper, "mutants" | "validate"> &
  Partial<Pick<PythonHelper, "mutantsAsync">>;

export interface PythonGeneratorDeps {
  readonly helper: HelperPort;
  readonly fs: FsPort;
  /** The base version of a changed file, so a change of type hints only is told apart (PE-28). */
  readonly base?: (path: string) => Buffer | null;
  /** Standard typing modules that a file in the repository shadows (`shadowedTyping`). */
  readonly localTyping?: () => readonly string[];
  /** Run-private scratch directory (absolute, outside the repository). */
  readonly scratch: string;
}

interface Pending {
  readonly candidate: Candidate;
  readonly mutant: PyMutant;
  verdict: Validity | null;
}

const HELPER_FAILURES: readonly string[] = [
  "helper-timeout",
  "helper-output-limit",
  "helper-crash",
];

function mutantsOptions(
  changed: readonly number[],
  options: GenerateOptions,
  base: Buffer | null,
  localTyping: readonly string[],
) {
  const operators = Object.fromEntries(
    PY_OPERATORS.map((op) => [op, options.operators.has(op)]),
  ) as Record<PyOperator, boolean>;
  return { changedLines: changed, operators, skipCalls: options.skipCalls, base, localTyping };
}

function preparedKey(path: string, bytes: Buffer, changed: readonly number[]): string {
  return `${path}\0${bytes.length}\0${changed.join(",")}`;
}

/** The key a probe site is stored under: the mutant's byte span in its file. */
export function siteKey(path: string, start: number, end: number): string {
  return `${path}\0${start}\0${end}`;
}

function matches(text: string, mutated: string, c: Candidate): boolean {
  return (
    mutated.length === text.length - (c.end - c.start) + c.replacement.length &&
    mutated.startsWith(c.replacement, c.start) &&
    mutated.slice(0, c.start) === text.slice(0, c.start) &&
    mutated.slice(c.start + c.replacement.length) === text.slice(c.end)
  );
}

export class PythonGenerator implements LanguageGenerator {
  readonly #deps: PythonGeneratorDeps;
  /** Changed files the helper could not analyse, by path (WF-E322, P4-W1). */
  readonly failures = new Map<string, AnalysisFailure>();
  /** Probe sites (first and last line of the innermost statement) by `siteKey`. */
  readonly sites = new Map<string, LineRange>();
  /** Anchor source text by `siteKey` (the Python text canary wraps it, R-PM2). */
  readonly anchors = new Map<string, string>();
  #files = 0;
  readonly #prepared = new Map<
    string,
    {
      readonly file: string;
      readonly bytes: Buffer;
      readonly result: ReturnType<HelperPort["mutants"]> | Error;
    }
  >();

  constructor(deps: PythonGeneratorDeps) {
    this.#deps = deps;
  }

  decode(bytes: Buffer): { readonly text: string; readonly bomBytes: number } {
    const { text, bomBytes } = decodePython(bytes);
    return { text, bomBytes };
  }

  #request(path: string, changed: readonly number[], options: GenerateOptions) {
    const local = this.#deps.localTyping?.() ?? [];
    return mutantsOptions(changed, options, this.#deps.base?.(path) ?? null, local);
  }

  /** Writes `bytes` to a fresh scratch file named like `path` and returns its absolute path. */
  stage(path: string, bytes: Buffer): string {
    const dir = `${this.#deps.scratch}/f${++this.#files}`;
    this.#deps.fs.mkdirp(dir);
    const file = `${dir}/${basename(path)}`;
    this.#deps.fs.writeFile(file, bytes);
    return file;
  }

  /** Whether `bytes` analyses at all (the base side of WF-E322, P4-W1). */
  analyse(path: string, bytes: Buffer): "ok" | AnalysisFailure {
    try {
      const result = this.#deps.helper.mutants(this.stage(path, bytes), bytes, {
        changedLines: [],
      });
      return result.skipped ?? "ok";
    } catch (error: unknown) {
      return helperFailure(error) ?? rethrow(error);
    }
  }

  generate(
    path: string,
    text: string,
    changed: readonly number[],
    options: GenerateOptions,
    bytes?: Buffer,
  ): FileCandidates {
    if (bytes === undefined) {
      throw new WouldfailError("WF-E401", `the Python front end got no bytes for ${path}`);
    }
    const source = decodePython(bytes);
    const stored = this.#prepared.get(preparedKey(path, bytes, changed));
    const ready = stored !== undefined && stored.bytes.equals(bytes) ? stored : undefined;
    const file = ready?.file ?? this.stage(path, bytes);
    let result: ReturnType<HelperPort["mutants"]>;
    try {
      const prepared = ready?.result;
      if (prepared instanceof Error) {
        throw prepared;
      }
      result =
        prepared ?? this.#deps.helper.mutants(file, bytes, this.#request(path, changed, options));
    } catch (error: unknown) {
      const failure = helperFailure(error) ?? rethrow(error);
      this.failures.set(path, failure);
      return { kind: "parse-error", message: (error as Error).message };
    }
    if (result.skipped !== null) {
      this.failures.set(path, result.skipped);
      return { kind: "parse-error", message: `${result.skipped}: ${result.detail}` };
    }
    const pending: Pending[] = [];
    for (const m of result.mutants) {
      if (m.pre !== null && m.pre.reason !== "pattern:clamp") {
        continue;
      }
      this.sites.set(siteKey(path, m.start, m.end), m.site);
      this.anchors.set(siteKey(path, m.start, m.end), m.anchorText);
      const candidate: Candidate = {
        operator: m.operator,
        start: source.textOffset(m.start),
        end: source.textOffset(m.end),
        replacement: m.replacement,
        function: m.function,
        anchorText: m.anchorText,
        anchor: m.anchor,
        equivalent: m.pre === null ? null : "pattern:clamp",
        bytes: { start: m.start, end: m.end, replacement: m.replacementBytes },
      };
      pending.push({ candidate, mutant: m, verdict: null });
    }
    return {
      kind: "ok",
      candidates: pending.map((p) => p.candidate),
      directives: pythonDirectives(text),
      executable: result.executable,
      validate: (mutated) => this.#check(file, text, pending, mutated),
    };
  }

  /**
   * P4-F3: runs the helper's `mutants` for every file before the synchronous planner, without
   * blocking the event loop, so SIGINT and SIGTERM take effect at once and kill the helper child.
   * `generate` then reuses each answer (a helper failure is replayed there as WF-E322). Returns
   * false when `signal` stopped it.
   */
  async prepare(
    files: ReadonlyArray<{
      readonly path: string;
      readonly bytes: Buffer;
      readonly changed: readonly number[];
    }>,
    options: GenerateOptions,
    signal: AbortSignal,
  ): Promise<boolean> {
    const run = this.#deps.helper.mutantsAsync;
    if (run === undefined) {
      return true;
    }
    for (const { path, bytes, changed } of files) {
      if (signal.aborted) {
        return false;
      }
      const file = this.stage(path, bytes);
      let result: ReturnType<HelperPort["mutants"]> | null;
      try {
        result = await run.call(
          this.#deps.helper,
          file,
          bytes,
          this.#request(path, changed, options),
          signal,
        );
      } catch (error: unknown) {
        if (helperFailure(error) === null) {
          throw error;
        }
        // Replayed by `generate`, which records the failure as for a blocking call.
        this.#prepared.set(preparedKey(path, bytes, changed), {
          file,
          bytes,
          result: error as Error,
        });
        continue;
      }
      if (result === null) {
        return false;
      }
      this.#prepared.set(preparedKey(path, bytes, changed), { file, bytes, result });
    }
    return !signal.aborted;
  }

  /** Fallback only: every Python file supplies its own check, so this is never trusted. */
  validate(): Validity {
    return false;
  }

  #check(file: string, text: string, pending: Pending[], mutated: string): Validity {
    const index = pending.findIndex((p) => matches(text, mutated, p.candidate));
    const target = pending[index];
    if (target === undefined) {
      return false;
    }
    if (target.verdict === null) {
      const batch = [
        target,
        ...pending.filter((p) => p !== target && p.verdict === null).slice(0, batchFor(text) - 1),
      ];
      const verdicts = this.#deps.helper.validate(
        file,
        batch.map((p) => ({
          start: p.mutant.start,
          end: p.mutant.end,
          replacement: p.mutant.replacement,
        })),
      );
      batch.forEach((p, i) => {
        const v = typeof verdicts === "string" ? undefined : verdicts[i];
        p.verdict =
          v === undefined
            ? false
            : v === null || v.reason === "pattern:clamp"
              ? true
              : v.reason === "bytecode-identical"
                ? "bytecode-identical"
                : false;
      });
    }
    return target.verdict ?? false;
  }
}

function helperFailure(error: unknown): HelperFailure | null {
  if (error instanceof WouldfailError && error.code === "WF-E322") {
    const reason = (error.details as { reason?: unknown } | undefined)?.reason;
    return typeof reason === "string" && HELPER_FAILURES.includes(reason)
      ? (reason as HelperFailure)
      : null;
  }
  return null;
}

function rethrow(error: unknown): never {
  throw error;
}
