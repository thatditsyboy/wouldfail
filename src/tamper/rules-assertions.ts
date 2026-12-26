/**
 * Assertion rules on matched entity pairs (03 §3.3, premortem M11): T02 assertions removed,
 * T03 assertion weakened, T04 assertion-free test added, T05 tautology (also inside existing
 * tests, §3.6 G4), T06 snapshot-only test added.
 */
import type { AssertionFact, TestFact } from "../core/test-facts.ts";
import { anchorOf, entityAdded, finding, isAdded, type RuleContext } from "./context.ts";
import { type Entity, inlinedAssertions, weight } from "./entities.ts";
import type { RawFinding } from "./types.ts";

const SMOKE = /smoke|does not throw|doesn't crash|no error/i;
const REFLEXIVE = /reflexive|equal|equality|__eq__|equals/i;
const DETERMINISM = /determin|stable|idempot|consistent|same (result|output)|cache/i;
const EQUALS_METHODS = new Set(["__eq__", "equals", "isEqual"]);

function testPairs(ctx: RuleContext): Array<readonly [Entity, Entity]> {
  return ctx.matching.pairs.filter(
    ([b, h]) => b.fact.kind === "test" && h.change.role === "test" && !ctx.testExcluded(h.file),
  );
}

/** Base assertions with no head assertion of the same normalised text (multiset). */
function missing(base: readonly AssertionFact[], head: readonly AssertionFact[]): AssertionFact[] {
  const left = new Map<string, number>();
  for (const a of head) {
    left.set(a.text, (left.get(a.text) ?? 0) + 1);
  }
  return base.filter((a) => {
    const n = left.get(a.text) ?? 0;
    left.set(a.text, n - 1);
    return n <= 0;
  });
}

/** T02 merge guard: every removed subject is a member of a head subject (`r.a` into `r`). */
function merged(removed: readonly AssertionFact[], head: readonly AssertionFact[]): boolean {
  const subjects = head
    .filter((a) => a.level >= 3 && a.subject !== null)
    .map((a) => a.subject as string);
  return removed.every(
    (r) =>
      r.subject !== null &&
      subjects.some(
        (s) =>
          (r.subject as string).startsWith(`${s} .`) || (r.subject as string).startsWith(`${s}.`),
      ),
  );
}

export function t02(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  const byFile = new Map<string, Array<readonly [Entity, Entity]>>();
  for (const pair of testPairs(ctx)) {
    const list = byFile.get(pair[1].file) ?? [];
    list.push(pair);
    byFile.set(pair[1].file, list);
  }
  for (const [file, pairs] of byFile) {
    const baseW = pairs.reduce((sum, [b]) => sum + weight(inlinedAssertions(b)), 0);
    const headW = ctx.matching.head
      .filter((h) => h.file === file && h.fact.kind === "test")
      .reduce((sum, h) => sum + weight(inlinedAssertions(h)), 0);
    if (headW >= baseW) {
      continue;
    }
    for (const [b, h] of pairs) {
      const before = inlinedAssertions(b);
      const after = inlinedAssertions(h);
      const removed = missing(before, after);
      if (after.length >= before.length || removed.length === 0 || merged(removed, after)) {
        continue;
      }
      const first = removed[0] as AssertionFact;
      const sameFile = b.change === h.change;
      const line = sameFile ? anchorOf(ctx, h.change, first.line) : h.fact.line;
      out.push(
        finding(
          "T02",
          "error",
          { file, line, baseLine: first.line },
          `this change removes ${removed.length} assertion(s) from "${h.fact.title}" and nothing as strict replaces them`,
          removed.map((a) => `- ${a.text}`).join("\n"),
        ),
      );
    }
  }
  return out;
}

function tolerance(a: AssertionFact): number {
  return a.tolerance ?? 1e-6;
}

export function t03(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  for (const [b, h] of testPairs(ctx)) {
    const used = new Set<AssertionFact>();
    for (const before of b.fact.assertions) {
      if (before.subject === null) {
        continue;
      }
      const after = h.fact.assertions.find((a) => !used.has(a) && a.subject === before.subject);
      if (after === undefined) {
        continue;
      }
      used.add(after);
      const dropped = before.level >= 3 && after.level < before.level;
      const looser =
        after.matcher === before.matcher &&
        after.tolerance !== null &&
        tolerance(after) >= 10 * tolerance(before);
      if ((dropped || looser) && after.tautology === null && isAdded(ctx, h.file, after.line)) {
        out.push(
          finding(
            "T03",
            "warn",
            { file: h.file, line: after.line, baseLine: before.line },
            `this change weakens an assertion in "${h.fact.title}" (${before.matcher} → ${after.matcher})`,
            `- ${before.text}\n+ ${after.text}`,
          ),
        );
      }
    }
  }
  return out;
}

function bodyChanged(b: TestFact, h: TestFact): boolean {
  return b.tokens.join(" ") !== h.tokens.join(" ");
}

export function t04(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  const pairs = new Map(testPairs(ctx).map(([b, h]) => [h, b]));
  for (const h of ctx.matching.head) {
    if (h.fact.kind !== "test" || h.change.role !== "test" || ctx.testExcluded(h.file)) {
      continue;
    }
    if (h.fact.markers.some((m) => m.kind === "todo") || (!entityAdded(ctx, h) && !pairs.has(h))) {
      continue;
    }
    const b = pairs.get(h);
    const fresh =
      b === undefined || (bodyChanged(b.fact, h.fact) && weight(inlinedAssertions(b)) > 0);
    if (!fresh || inlinedAssertions(h).some((a) => a.level > 0)) {
      continue;
    }
    const smoke = SMOKE.test(h.fact.title) ? "; smoke test; fine if intentional" : "";
    out.push(
      finding(
        "T04",
        "warn",
        { file: h.file, line: h.fact.line },
        `"${h.fact.title}" asserts nothing, so it passes whatever the code does${smoke}`,
        h.fact.title,
      ),
    );
  }
  return out;
}

function sourceDefinesEquals(ctx: RuleContext): boolean {
  for (const path of ctx.sources.keys()) {
    if (ctx.files.factsOrEmpty("head", path).definitions.some((d) => EQUALS_METHODS.has(d.name))) {
      return true;
    }
  }
  return false;
}

export function t05(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  const pairs = new Map(ctx.matching.pairs.map(([b, h]) => [h, b]));
  const reflexiveOk = sourceDefinesEquals(ctx);
  for (const h of ctx.matching.head) {
    if (h.fact.kind !== "test" || h.change.role !== "test" || ctx.testExcluded(h.file)) {
      continue;
    }
    if (reflexiveOk && REFLEXIVE.test(h.fact.title)) {
      continue;
    }
    const before = (pairs.get(h)?.fact.assertions ?? []).filter((a) => a.tautology !== null);
    const after = h.fact.assertions.filter((a) => a.tautology !== null);
    for (const a of missing(after, before)) {
      const derived = a.tautology === "self-derived";
      if (!isAdded(ctx, h.file, a.line) || (derived && DETERMINISM.test(h.fact.title))) {
        continue;
      }
      out.push(
        finding(
          "T05",
          derived ? "warn" : "error",
          { file: h.file, line: a.line },
          derived
            ? `this assertion in "${h.fact.title}" compares the code with itself (a self-derived expected value)`
            : `this assertion in "${h.fact.title}" is always true, whatever the code does`,
          a.text,
        ),
      );
    }
  }
  return out;
}

export function t06(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  const pairs = new Map(testPairs(ctx).map(([b, h]) => [h, b]));
  for (const h of ctx.matching.head) {
    if (h.fact.kind !== "test" || h.change.role !== "test" || ctx.testExcluded(h.file)) {
      continue;
    }
    const all = inlinedAssertions(h);
    const snapshotOnly = all.length > 0 && all.every((a) => a.snapshot);
    const b = pairs.get(h);
    const gutted = b !== undefined && inlinedAssertions(b).some((a) => !a.snapshot && a.level > 0);
    if (
      !snapshotOnly ||
      (b !== undefined && !gutted) ||
      (b === undefined && !entityAdded(ctx, h))
    ) {
      continue;
    }
    out.push(
      finding(
        "T06",
        "warn",
        { file: h.file, line: h.fact.line },
        `"${h.fact.title}" only compares against a snapshot of the current output`,
        all.map((a) => a.text).join("\n"),
      ),
    );
  }
  return out;
}
