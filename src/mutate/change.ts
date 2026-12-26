/**
 * Generation for a whole scoped change (02 §2.3, §2.4): read each in-scope source file, hand it
 * to its language's front end, then plan (suppress, dedupe, sample, number). Language front ends
 * are passed in by the pipeline, since mutate/ may not import lang/* (02 §5.2).
 */
import type { ConfigValue } from "../config/schema.ts";
import {
  type LanguageGenerator,
  type MutantPlan,
  OPERATOR_PRIORITY,
  type UncoveredLine,
} from "../core/mutant-types.ts";
import { comparePaths } from "../core/paths.ts";
import type { Language, ScopedFile } from "../core/types.ts";
import { decodeSource, defaultSeed, MAX_CHANGED_LINES } from "./inputs.ts";
import { type PlanFile, planMutants } from "./plan.ts";

export interface PlanRequest {
  /** Fingerprints to force in first (the hook's previous survivors). */
  readonly forced?: readonly string[];
}

export interface ChangeInput {
  /** Every scoped file (source, test, config); only `source` files are mutated. */
  readonly files: readonly ScopedFile[];
  readonly values: ReadonlyMap<string, ConfigValue>;
  readHead(paths: readonly string[]): ReadonlyMap<string, Buffer>;
  baseTree(): string;
  /** Tree of the head commit, or of HEAD for a working-tree range. */
  headTree(): string;
  readonly forced: readonly string[];
}

/** Why an in-scope source file has no selected mutant (P2-W2, P2-W4). */
export type NoMutantReason =
  | "parse error"
  | "not mutated: no generator for this language in this build"
  | "not mutated: the head content could not be read"
  | "not sampled"
  | "every candidate is ignored, equivalent or invalid"
  | "no changed code"
  | "no mutable code"
  | `skipped: ${string}`;

/** Accounting for one in-scope source file. */
export interface FileAccount {
  readonly path: string;
  /** Selected mutants. */
  readonly mutants: number;
  /** Changed code lines that got no candidate, with the reason (P2-W1). */
  readonly uncovered: readonly UncoveredLine[];
  /** A changed line holds code that runs, or the front end could not tell (PE-28). */
  readonly executable: boolean;
  /** Set when `mutants` is 0. */
  readonly reason: NoMutantReason | null;
}

export interface ChangePlan {
  readonly plan: MutantPlan;
  /** Changed source files that could not be parsed (P2-W3: cannot-measure, WF-E322). */
  readonly parseErrors: ReadonlyArray<{ readonly path: string; readonly message: string }>;
  /** One entry per in-scope source file, sorted by path. */
  readonly files: readonly FileAccount[];
}

export type Generators = Partial<Record<Language, LanguageGenerator>>;

function seedOf(input: ChangeInput): number {
  const configured = input.values.get("seed");
  return typeof configured === "number"
    ? configured
    : defaultSeed(input.files, (paths) => input.readHead(paths), {
        baseTree: () => input.baseTree(),
        headTree: () => input.headTree(),
      });
}

interface Generated {
  readonly plans: PlanFile[];
  readonly parseErrors: Array<{ path: string; message: string }>;
  readonly early: Map<string, NoMutantReason>;
  readonly uncovered: Map<string, readonly UncoveredLine[]>;
  /** Files whose changed lines hold nothing that runs. */
  readonly inert: Set<string>;
}

function generateAll(input: ChangeInput, generators: Generators): Generated {
  const values = input.values;
  const sources = input.files.filter((f) => f.role === "source");
  const options = {
    operators: new Set(OPERATOR_PRIORITY.filter((op) => values.get(`operators.${op}`) !== false)),
    skipCalls: (values.get("skipCalls") as readonly string[] | undefined) ?? [],
  };
  const bytes = input.readHead(sources.map((f) => f.path));
  const out: Generated = {
    plans: [],
    parseErrors: [],
    early: new Map(),
    uncovered: new Map(),
    inert: new Set(),
  };
  for (const file of sources) {
    const content = bytes.get(file.path);
    const generator = file.language === null ? undefined : generators[file.language];
    if (generator === undefined) {
      out.early.set(file.path, "not mutated: no generator for this language in this build");
      continue;
    }
    if (content === undefined) {
      out.early.set(file.path, "not mutated: the head content could not be read");
      continue;
    }
    const { text, bomBytes } = generator.decode?.(content) ?? decodeSource(content);
    const found = generator.generate(file.path, text, file.lines, options, content);
    if (found.kind === "parse-error") {
      out.parseErrors.push({ path: file.path, message: found.message });
      out.early.set(file.path, "parse error");
      continue;
    }
    out.uncovered.set(file.path, found.uncovered ?? []);
    if (found.executable === false) {
      out.inert.add(file.path);
    }
    const validate =
      found.validate ?? ((mutated: string) => generator.validate(file.path, mutated));
    const { candidates, directives } = found;
    out.plans.push({ path: file.path, text, bomBytes, candidates, directives, validate });
  }
  return out;
}

function reasonFor(
  path: string,
  plan: MutantPlan,
  uncovered: readonly UncoveredLine[],
): NoMutantReason {
  if (plan.notSampled.includes(path)) {
    return "not sampled";
  }
  if (plan.mutants.some((m) => m.file === path)) {
    return "every candidate is ignored, equivalent or invalid";
  }
  if (uncovered.length === 0) {
    return "no changed code";
  }
  // A file with no candidate whose only mutable-looking code is in skip-list contexts is named
  // by those contexts (P2-W4); signature and brace lines do not hide them.
  const contexts = [...new Set(uncovered.map((u) => u.reason))].filter(
    (r) => r !== "no-mutable-code",
  );
  return contexts.length === 0 ? "no mutable code" : `skipped: ${contexts.sort().join(", ")}`;
}

export function planScopedChange(input: ChangeInput, generators: Generators): ChangePlan {
  const values = input.values;
  const sources = input.files.filter((f) => f.role === "source");
  const generated = generateAll(input, generators);
  const plan = planMutants(generated.plans, {
    seed: seedOf(input),
    maxMutants: Number(values.get("maxMutants")),
    maxMutantsPerLine: Number(values.get("maxMutantsPerLine")),
    equivalents: (values.get("equivalent") as readonly string[] | undefined) ?? [],
    forced: input.forced,
    lineCap: MAX_CHANGED_LINES,
  });
  const selected = new Set(plan.dispatch);
  const counts = new Map<string, number>();
  const lines = new Set<string>();
  for (const m of plan.mutants.filter((x) => selected.has(x.id))) {
    counts.set(m.file, (counts.get(m.file) ?? 0) + 1);
    lines.add(`${m.file}:${m.line}`);
  }
  const files = sources
    .map((f) => f.path)
    .sort(comparePaths)
    .map((path): FileAccount => {
      // A last resort in the first wave (PE-27a) covers a line the front end listed.
      const uncovered = (generated.uncovered.get(path) ?? []).filter(
        (u) => !lines.has(`${path}:${u.line}`),
      );
      const mutants = counts.get(path) ?? 0;
      const reason =
        mutants > 0 ? null : (generated.early.get(path) ?? reasonFor(path, plan, uncovered));
      return { path, mutants, uncovered, executable: !generated.inert.has(path), reason };
    });
  return { plan, parseErrors: generated.parseErrors, files };
}
