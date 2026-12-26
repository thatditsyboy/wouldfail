/**
 * Test entities across the change and their matching (03 §3.1): by identity first (file through
 * renames, describe chain and title), then by body similarity (token-Jaccard ≥ 0.8, any file:
 * renames and moves), then table consolidation (`.each` / `parametrize` absorbing tests of the
 * same shape). Rules then compare matched pairs (premortem M11), never hunk-paired lines.
 */
import { appendAll } from "../core/arrays.ts";
import type { AssertionFact, FileFacts, HelperFact, TestFact } from "../core/test-facts.ts";
import type { Files } from "./files.ts";
import type { ChangedFile } from "./types.ts";

export const MOVE_SIMILARITY = 0.8;
const MAX_COMPARISONS = 2_000_000;

export interface Entity {
  /** Head path of the file (base files are mapped through renames). */
  readonly file: string;
  /** The path on this entity's own side. */
  readonly sidePath: string;
  readonly fact: TestFact;
  readonly facts: FileFacts;
  readonly change: ChangedFile;
}

export interface Matching {
  readonly pairs: ReadonlyArray<readonly [Entity, Entity]>;
  /** Base tests with no head counterpart and not absorbed by a table. */
  readonly removed: readonly Entity[];
  /** Head entities with no base counterpart. */
  readonly added: readonly Entity[];
  /** Base tests absorbed into a new table test. */
  readonly consolidated: ReadonlyMap<Entity, Entity>;
  readonly base: readonly Entity[];
  readonly head: readonly Entity[];
}

/** Multiset token-Jaccard: Σ min / Σ max over token counts (TC-TMP-008). */
export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) {
    return 1;
  }
  const counts = new Map<string, [number, number]>();
  for (const t of a) {
    const c = counts.get(t) ?? [0, 0];
    c[0]++;
    counts.set(t, c);
  }
  for (const t of b) {
    const c = counts.get(t) ?? [0, 0];
    c[1]++;
    counts.set(t, c);
  }
  let min = 0;
  let max = 0;
  for (const [x, y] of counts.values()) {
    min += Math.min(x, y);
    max += Math.max(x, y);
  }
  return max === 0 ? 0 : min / max;
}

function collect(files: Files, changes: readonly ChangedFile[], side: "base" | "head"): Entity[] {
  const out: Entity[] = [];
  for (const change of changes) {
    const sidePath =
      side === "base" ? files.basePath(change) : change.status === "deleted" ? null : change.path;
    if (sidePath === null) {
      continue;
    }
    const facts = files.factsOrEmpty(side, sidePath);
    for (const fact of facts.tests) {
      out.push({ file: change.path, sidePath, fact, facts, change });
    }
  }
  return out;
}

const identity = (e: Entity): string => `${e.file}\0${e.fact.kind}\0${e.fact.id}`;

function byIdentity(base: Entity[], head: Entity[], pairs: Array<[Entity, Entity]>): void {
  const queue = new Map<string, Entity[]>();
  for (const h of head) {
    const list = queue.get(identity(h)) ?? [];
    list.push(h);
    queue.set(identity(h), list);
  }
  for (const b of base) {
    const h = queue.get(identity(b))?.shift();
    if (h !== undefined) {
      pairs.push([b, h]);
    }
  }
}

function bySimilarity(
  base: readonly Entity[],
  head: readonly Entity[],
  pairs: Array<[Entity, Entity]>,
  tokens: (e: Entity) => readonly string[],
): void {
  if (base.length * head.length > MAX_COMPARISONS) {
    return;
  }
  const candidates: Array<{ b: Entity; h: Entity; s: number; order: number }> = [];
  let order = 0;
  for (const b of base) {
    for (const h of head) {
      if (b.fact.kind !== "test" || h.fact.kind !== "test" || tokens(b).length === 0) {
        continue;
      }
      const s = jaccard(tokens(b), tokens(h));
      if (s >= MOVE_SIMILARITY) {
        candidates.push({ b, h, s, order: order++ });
      }
    }
  }
  candidates.sort((x, y) => y.s - x.s || x.order - y.order);
  const used = new Set<Entity>();
  for (const c of candidates) {
    if (!used.has(c.b) && !used.has(c.h)) {
      used.add(c.b);
      used.add(c.h);
      pairs.push([c.b, c.h]);
    }
  }
}

function consolidate(base: readonly Entity[], head: readonly Entity[]): Map<Entity, Entity> {
  const absorbed = new Map<Entity, Entity>();
  for (const table of head.filter((h) => h.fact.kind === "test" && (h.fact.rows ?? 0) >= 2)) {
    const fits = base
      .filter((b) => b.fact.kind === "test" && !absorbed.has(b))
      .map((b) => ({ b, s: jaccard(b.fact.shape, table.fact.shape) }))
      .filter((x) => x.s >= MOVE_SIMILARITY)
      .sort((x, y) => y.s - x.s)
      .slice(0, table.fact.rows ?? 0);
    for (const { b } of fits) {
      absorbed.set(b, table);
    }
  }
  return absorbed;
}

export function matchEntities(files: Files, changes: readonly ChangedFile[]): Matching {
  const base = collect(files, changes, "base");
  const head = collect(files, changes, "head");
  const pairs: Array<[Entity, Entity]> = [];
  byIdentity(base, head, pairs);
  const pairedOf = () => new Set(pairs.flat());
  let paired = pairedOf();
  bySimilarity(
    base.filter((b) => !paired.has(b)),
    head.filter((h) => !paired.has(h)),
    pairs,
    (e) => e.fact.tokens,
  );
  paired = pairedOf();
  const consolidated = consolidate(
    base.filter((b) => !paired.has(b)),
    head.filter((h) => !paired.has(h)),
  );
  return {
    pairs,
    removed: base.filter((b) => !paired.has(b) && !consolidated.has(b)),
    added: head.filter((h) => !paired.has(h)),
    consolidated,
    base,
    head,
  };
}

const ASSERTING_HELPER = /^(assert|expect|check|verify|should)/;
/** The frameworks' own `expect`/`assert` are recognised calls, never helpers. */
const FRAMEWORK =
  /^(vitest|@jest\/globals|jest|chai|assert|node:assert|node:assert\/strict|node:test|bun:test|pytest|unittest|@testing-library\/.*|expect-type|power-assert)$/;

/**
 * A test's assertions with same-file helpers inlined one level (03 §3.1), plus a level-2
 * stand-in for each call to an imported helper named `assert*`/`expect*`/`check*`/`verify*`.
 */
export function inlinedAssertions(entity: Entity): AssertionFact[] {
  const helpers = new Map<string, HelperFact>(entity.facts.helpers.map((h) => [h.name, h]));
  const imported = new Set(
    entity.facts.imports
      .filter((i) => !FRAMEWORK.test(i.source))
      .flatMap((i) => i.names.map((n) => n.local)),
  );
  const out = [...entity.fact.assertions];
  const recognised = new Set(out.map((a) => a.matcher));
  for (const call of entity.fact.calls) {
    const helper = helpers.get(call);
    if (helper !== undefined && helper.assertions.length > 0) {
      appendAll(out, helper.assertions);
    } else if (imported.has(call) && ASSERTING_HELPER.test(call) && !recognised.has(call)) {
      out.push(helperStandIn(call, entity.fact.line));
    }
  }
  return out;
}

function helperStandIn(name: string, line: number): AssertionFact {
  return {
    line,
    level: 2,
    matcher: name,
    subject: null,
    expected: null,
    snapshot: false,
    tautology: null,
    calls: [],
    tolerance: null,
    text: `${name}(...)`,
  };
}

/** W(t): the sum of assertion levels, tautologies excluded (03 §3.3 T02). */
export function weight(assertions: readonly AssertionFact[]): number {
  return assertions.reduce((sum, a) => sum + (a.tautology === null ? a.level : 0), 0);
}
