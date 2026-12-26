/**
 * In-process generation for MUT cases (06a): plans mutants for in-memory sources the way the
 * pipeline does after scoping (02 §2.3, §2.4), without git, a sandbox or a test run.
 */
import { type ConfigValue, KEYS } from "../../src/config/schema.ts";
import type { MutantPlan, MutantRecord } from "../../src/core/mutant-types.ts";
import type { ScopedFile } from "../../src/core/types.ts";
import { JS_GENERATOR } from "../../src/lang/js/generate.ts";
import { type ChangePlan, planScopedChange } from "../../src/mutate/change.ts";
import { languageOf } from "../../src/scope/patterns.ts";

export interface PlanSpec {
  /** Path → source text (or bytes). */
  readonly files: Readonly<Record<string, string | Buffer>>;
  /** Path → changed lines; default: every line of the file. */
  readonly changed?: Readonly<Record<string, readonly number[]>>;
  /** Config values by dotted path, over the defaults. */
  readonly config?: Readonly<Record<string, ConfigValue>>;
  readonly forced?: readonly string[];
  /** Head tree hash for the seed; defaults to the empty tree. */
  readonly headTree?: string;
  /** Test files: in scope (seed input) but never mutated. */
  readonly tests?: Readonly<Record<string, string>>;
}

function allLines(text: string): number[] {
  const count = text.split("\n").length;
  return Array.from({ length: count }, (_, i) => i + 1);
}

export function changeOf(spec: PlanSpec): ChangePlan {
  const bytes = new Map<string, Buffer>();
  const scoped: ScopedFile[] = [];
  for (const [path, content] of Object.entries(spec.files)) {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    bytes.set(path, buf);
    const lines = spec.changed?.[path] ?? allLines(buf.toString("utf8"));
    scoped.push({
      path,
      oldPath: null,
      role: "source",
      language: languageOf(path),
      changedLines: lines.length,
      lines,
      mutable: true,
    });
  }
  for (const [path, content] of Object.entries(spec.tests ?? {})) {
    bytes.set(path, Buffer.from(content, "utf8"));
    scoped.push({
      path,
      oldPath: null,
      role: "test",
      language: languageOf(path),
      changedLines: 1,
      lines: [1],
      mutable: false,
    });
  }
  const values = new Map<string, ConfigValue>(KEYS.map((k) => [k.path, k.default]));
  for (const [key, value] of Object.entries(spec.config ?? {})) {
    values.set(key, value);
  }
  return planScopedChange(
    {
      files: scoped,
      values,
      readHead: (paths) =>
        new Map(paths.flatMap((p) => (bytes.has(p) ? [[p, bytes.get(p) as Buffer]] : []))),
      baseTree: () => "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      headTree: () => spec.headTree ?? "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      forced: spec.forced ?? [],
    },
    { js: JS_GENERATOR, ts: JS_GENERATOR },
  );
}

export function planOf(spec: PlanSpec): MutantPlan {
  return changeOf(spec).plan;
}

/** Every reported mutant of a single-file source, with a high cap so nothing is sampled away. */
export function mutantsOf(
  source: string,
  path = "src/a.ts",
  config: Readonly<Record<string, ConfigValue>> = {},
): MutantRecord[] {
  return [
    ...planOf({
      files: { [path]: source },
      config: { maxMutants: 1000, maxMutantsPerLine: 8, ...config },
    }).mutants,
  ];
}

/** `operator original -> replacement` triples, for compact assertions. */
export function triples(mutants: readonly MutantRecord[]): string[] {
  return mutants.map((m) => `${m.operator} ${m.original} -> ${m.replacement}`);
}

/** Mutants whose span starts on `line`. */
export function onLine(mutants: readonly MutantRecord[], line: number): MutantRecord[] {
  return mutants.filter((m) => m.line === line);
}
