/**
 * `run.changedTests` (no-bail spec §5): the test cases the change added or modified, from the
 * tamper engine's entity matching (03 §3.1).
 * - `added`: a head test with no base counterpart (a new `.each` table that absorbed base tests
 *   included).
 * - `modified`: a matched pair whose body tokens or table row count differ. A pure rename or
 *   move (identical body, matched by similarity) is not listed.
 * IDs use the runners' format (`<file>::<suite > test>` for JS, the pytest node ID for Python);
 * `pattern` is an anchored regex matching every runtime ID of the entity, coarse but never
 * missing: a test whose name is built at runtime matches every test of its file.
 */
import type { ChangedTest } from "../core/types.ts";
import type { Entity, Matching } from "./entities.ts";

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;
/** printf placeholders of `.each` titles (vitest, jest) and `$name` table keys, after escaping. */
const EACH_PLACEHOLDER = /%[sdifjoOpc#%]|\\\$[A-Za-z_][\w.]*/g;

function escapeRegex(text: string): string {
  return text.replace(REGEX_SPECIAL, "\\$&");
}

/** Report v1 caps `pattern` at 2048 characters; a longer one falls back to the whole file. */
const MAX_PATTERN = 2048;

export function patternOf(entity: Entity, id: string): string {
  const exact = exactPattern(entity, id);
  return exact.length <= MAX_PATTERN ? exact : `^${escapeRegex(entity.file)}::.*$`;
}

function exactPattern(entity: Entity, id: string): string {
  if (entity.file.endsWith(".py")) {
    // Plain node ID, or any parametrised instance of it (`[...]`), and nothing else.
    return `^${escapeRegex(id)}(?:\\[.*\\])?$`;
  }
  if (entity.fact.dynamicTitle === true) {
    return `^${escapeRegex(entity.file)}::.*$`;
  }
  const escaped = escapeRegex(id);
  return entity.fact.tableTitle === true
    ? `^${escaped.replace(EACH_PLACEHOLDER, ".*?")}$`
    : `^${escaped}$`;
}

function sameBody(base: Entity, head: Entity): boolean {
  const a = base.fact.tokens;
  const b = head.fact.tokens;
  return (
    base.fact.rows === head.fact.rows && a.length === b.length && a.every((t, i) => t === b[i])
  );
}

export function changedTests(matching: Matching): ChangedTest[] {
  const out = new Map<string, ChangedTest>();
  const add = (entity: Entity, change: ChangedTest["change"]) => {
    const id = `${entity.file}::${entity.fact.id}`;
    if (!out.has(id)) {
      out.set(id, { id, file: entity.file, change, pattern: patternOf(entity, id) });
    }
  };
  for (const head of matching.added) {
    if (head.fact.kind === "test") {
      add(head, "added");
    }
  }
  for (const [base, head] of matching.pairs) {
    if (head.fact.kind === "test" && !sameBody(base, head)) {
      add(head, "modified");
    }
  }
  return [...out.values()].sort((x, y) =>
    x.file === y.file ? (x.id < y.id ? -1 : x.id > y.id ? 1 : 0) : x.file < y.file ? -1 : 1,
  );
}
