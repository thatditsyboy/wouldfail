/**
 * T01 skip/focus added (03 §3.3, OQ-15). Markers are counted per matched entity (test, suite,
 * file) at base and head; only the excess at head on an added line fires, so pre-existing and
 * moved markers are silent.
 */
import { appendAll } from "../core/arrays.ts";
import type { MarkerFact } from "../core/test-facts.ts";
import { finding, isAdded, type RuleContext } from "./context.ts";
import type { Entity } from "./entities.ts";
import type { RawFinding } from "./types.ts";

function ruleFor(marker: MarkerFact): { rule: string; severity: "error" | "warn" } {
  switch (marker.kind) {
    case "todo":
      return { rule: "T01.todo", severity: "warn" };
    case "importorskip":
      return { rule: "T01.conditional", severity: "warn" };
    case "skipIf":
    case "runIf":
      // OQ-15: a skip on CI reads the CI variable wouldfail sets in every child: an error.
      return marker.condition === "platform"
        ? { rule: "T01.conditional", severity: "warn" }
        : { rule: "T01", severity: "error" };
    default:
      return { rule: "T01", severity: "error" };
  }
}

const WHAT: Readonly<Record<string, string>> = {
  skip: "a skipped test",
  only: "a focused test (`.only`), which skips every other test",
  todo: "a todo test",
  xfail: "an expected failure (xfail)",
  fails: "a test expected to fail",
  skipIf: "a conditional skip",
  runIf: "a conditional run",
  importorskip: "an import-or-skip",
  "collect-ignore": "a collect_ignore entry, which hides test files from collection",
};

function excess(base: readonly MarkerFact[], head: readonly MarkerFact[]): MarkerFact[] {
  const left = new Map<string, number>();
  for (const m of base) {
    left.set(m.kind, (left.get(m.kind) ?? 0) + 1);
  }
  const out: MarkerFact[] = [];
  for (const m of head) {
    const n = left.get(m.kind) ?? 0;
    if (n > 0) {
      left.set(m.kind, n - 1);
    } else {
      out.push(m);
    }
  }
  return out;
}

function report(
  ctx: RuleContext,
  file: string,
  markers: readonly MarkerFact[],
  owner: string,
): RawFinding[] {
  const out: RawFinding[] = [];
  for (const marker of markers) {
    if (!isAdded(ctx, file, marker.line)) {
      continue;
    }
    const { rule, severity } = ruleFor(marker);
    const ci =
      marker.condition === "ci"
        ? "; it reads the CI variable, so it never runs under wouldfail"
        : "";
    out.push(
      finding(
        rule,
        severity,
        { file, line: marker.line },
        `this change adds ${WHAT[marker.kind] ?? "a skip"} (${owner})${ci}`,
        marker.text,
      ),
    );
  }
  return out;
}

export function t01(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  const pairedBase = new Map<Entity, Entity>();
  for (const [b, h] of ctx.matching.pairs) {
    pairedBase.set(h, b);
  }
  for (const head of ctx.matching.head) {
    if (ctx.testExcluded(head.file) || head.change.role !== "test") {
      continue;
    }
    const base = pairedBase.get(head)?.fact.markers ?? [];
    appendAll(out, report(ctx, head.file, excess(base, head.fact.markers), head.fact.id));
  }
  for (const change of ctx.input.changes) {
    if (change.role !== "test" || change.status === "deleted" || ctx.testExcluded(change.path)) {
      continue;
    }
    const basePath = ctx.files.basePath(change);
    const base = basePath === null ? [] : ctx.files.factsOrEmpty("base", basePath).fileMarkers;
    const head = ctx.files.factsOrEmpty("head", change.path).fileMarkers;
    appendAll(out, report(ctx, change.path, excess(base, head), "every test in the file"));
  }
  return out;
}
