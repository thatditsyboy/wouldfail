/**
 * `T06.rewritten` (PLAN §3.6.2 G4): an existing snapshot entry (jest/vitest `.snap`, syrupy
 * `.ambr`, or an inline snapshot) whose value the change rewrites while it also changes the
 * source under test. New entries, removed entries and header or line-ending changes are silent.
 */
import { appendAll } from "../core/arrays.ts";
import { finding, isAdded, type RuleContext } from "./context.ts";
import { langOf } from "./files.ts";
import { dirOf, importTargets } from "./resolve.ts";
import type { ChangedFile, RawFinding } from "./types.ts";

interface Entry {
  readonly name: string;
  readonly value: string;
  readonly line: number;
}

const JEST_ENTRY = /^exports\[`((?:[^`\\]|\\.)*)`\] = `((?:[^`\\]|\\.)*)`;$/gm;

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) {
    line++;
  }
  return line;
}

function normalize(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();
}

function jestEntries(text: string): Entry[] {
  const out: Entry[] = [];
  for (const m of text.replace(/\r\n/g, "\n").matchAll(JEST_ENTRY)) {
    out.push({ name: m[1] ?? "", value: normalize(m[2] ?? ""), line: lineAt(text, m.index) });
  }
  return out;
}

function syrupyEntries(text: string): Entry[] {
  const out: Entry[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let current: { name: string; line: number; body: string[] } | null = null;
  for (const [i, line] of lines.entries()) {
    if (line.startsWith("# name: ")) {
      current = { name: line.slice("# name: ".length).trim(), line: i + 1, body: [] };
    } else if (line.startsWith("# ---") && current !== null) {
      out.push({
        name: current.name,
        value: normalize(current.body.join("\n")),
        line: current.line,
      });
      current = null;
    } else if (current !== null) {
      current.body.push(line);
    }
  }
  return out;
}

/** The test file a snapshot file belongs to: `dir/__snapshots__/x.test.ts.snap` → `dir/x.test.ts`. */
function testFileOf(path: string): string {
  const dir = dirOf(dirOf(path));
  const name = path
    .slice(path.lastIndexOf("/") + 1)
    .replace(/\.snap$/, "")
    .replace(/\.ambr$/, ".py");
  return dir === "" ? name : `${dir}/${name}`;
}

/** True when the test file imports a changed source module (or, unknown, when `S` is non-empty). */
function testsChangedSource(ctx: RuleContext, testFile: string): boolean {
  const lang = langOf(testFile);
  if (lang === null || !ctx.files.existsAtHead(testFile)) {
    return ctx.sources.size > 0;
  }
  const facts = ctx.files.factsOrEmpty("head", testFile);
  return facts.imports.some((i) =>
    importTargets(testFile, i, lang, (p) => ctx.files.existsAtHead(p)).some((t) =>
      ctx.sources.has(t),
    ),
  );
}

function rewrittenFile(ctx: RuleContext, change: ChangedFile): RawFinding[] {
  const basePath = ctx.files.basePath(change);
  const before = basePath === null ? null : ctx.files.text("base", basePath);
  const after = ctx.files.text("head", change.path);
  if (before === null || after === null || !testsChangedSource(ctx, testFileOf(change.path))) {
    return [];
  }
  const parse = change.path.endsWith(".ambr") ? syrupyEntries : jestEntries;
  const old = new Map(parse(before).map((e) => [e.name, e.value]));
  return parse(after)
    .filter((e) => old.has(e.name) && old.get(e.name) !== e.value)
    .map((e) =>
      finding(
        "T06.rewritten",
        "warn",
        { file: change.path, line: e.line },
        `this change rewrites the existing snapshot "${e.name}" while it changes the code under test`,
        e.name,
      ),
    );
}

export function t06Rewritten(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  for (const change of ctx.input.changes) {
    if (
      (change.path.endsWith(".snap") || change.path.endsWith(".ambr")) &&
      change.status !== "deleted" &&
      change.status !== "added" &&
      !ctx.excluded(change.path)
    ) {
      appendAll(out, rewrittenFile(ctx, change));
    }
  }
  for (const [b, h] of ctx.matching.pairs) {
    const before = b.fact.inlineSnapshots;
    const after = h.fact.inlineSnapshots;
    if (before.length === 0 || before.length !== after.length || !testsChangedSource(ctx, h.file)) {
      continue;
    }
    for (const [i, snap] of after.entries()) {
      if (snap.value !== before[i]?.value && isAdded(ctx, h.file, snap.line)) {
        out.push(
          finding(
            "T06.rewritten",
            "warn",
            { file: h.file, line: snap.line },
            `this change rewrites the inline snapshot in "${h.fact.title}" while it changes the code under test`,
            h.fact.title,
          ),
        );
      }
    }
  }
  return out;
}
