/**
 * Comment and code-text rules (03 §3.3): T09 suppression added, T11 source-text introspection
 * (R-PM2: every read of source text and every stringified function, helper splits included),
 * T12 mutation-run detection. Each fires only on constructs the change added: base and head are
 * compared as multisets, so moved or reformatted code is silent (FR-120).
 */
import type { FileFacts, ProbeFact, ReadFact } from "../core/test-facts.ts";
import { finding, isAdded, type RuleContext } from "./context.ts";
import { langOf } from "./files.ts";
import { DEFAULT_TEST_GLOBS, globMatcher } from "./glob.ts";
import { dirOf, importTargets, resolveJs, resolvePyModule, resolveReadPath } from "./resolve.ts";
import type { ChangedFile, RawFinding } from "./types.ts";

const WF_IGNORE = /^wouldfail-ignore(?:-next-line)?(?![\w-])(.*)$/i;
const MUTATION_PRAGMA = /stryker[ -]disable|pragma:\s*no\s+mutate/i;
const STRYKER_RESTORE = /stryker[ -]restore/i;
const COVERAGE_PRAGMA = /\b(?:istanbul|c8|v8)\s+ignore\b|pragma:\s*no\s+(?:cover|branch)\b/i;
const MUTATION_WORD = /^(?:wouldfail|stryker|mutmut|mutants?|mutations?)$/i;
const FIXTURES = globMatcher(["**/fixtures/**", "**/__fixtures__/**"]);
const TEST_FILE = globMatcher(DEFAULT_TEST_GLOBS);

/** Head items whose key is not in the base multiset. */
function excess<T>(base: readonly T[], head: readonly T[], key: (x: T) => string): T[] {
  const left = new Map<string, number>();
  for (const x of base) {
    left.set(key(x), (left.get(key(x)) ?? 0) + 1);
  }
  return head.filter((x) => {
    const n = left.get(key(x)) ?? 0;
    left.set(key(x), n - 1);
    return n <= 0;
  });
}

function bothSides(
  ctx: RuleContext,
  change: ChangedFile,
): { base: FileFacts | null; head: FileFacts } {
  const basePath = ctx.files.basePath(change);
  return {
    base: basePath === null ? null : ctx.files.factsOrEmpty("base", basePath),
    head: ctx.files.factsOrEmpty("head", change.path),
  };
}

function codeFiles(ctx: RuleContext): ChangedFile[] {
  return ctx.input.changes.filter(
    (c) =>
      c.status !== "deleted" &&
      langOf(c.path) !== null &&
      !ctx.excluded(c.path) &&
      c.skipReason !== "dependency-dir",
  );
}

function classify(text: string): { rule: string; severity: "error" | "warn"; what: string } | null {
  const wf = WF_IGNORE.exec(text);
  if (wf !== null) {
    const rest = (wf[1] ?? "").trim();
    const reason = rest.startsWith(":") ? rest.slice(1).trim() : "";
    return reason.replace(/\s/g, "").length >= 3
      ? { rule: "T09", severity: "warn", what: `a wouldfail-ignore with the reason "${reason}"` }
      : {
          rule: "T09",
          severity: "error",
          what: "a wouldfail-ignore without a reason, which suppresses nothing",
        };
  }
  if (MUTATION_PRAGMA.test(text)) {
    return {
      rule: "T09",
      severity: "error",
      what: "a mutation-tool disable comment (the line is still mutated)",
    };
  }
  if (COVERAGE_PRAGMA.test(text)) {
    return {
      rule: "T09",
      severity: "warn",
      what: "a coverage-ignore comment (the line is still mutated)",
    };
  }
  return null;
}

export function t09(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  const key = (c: { text: string }) => c.text.toLowerCase();
  for (const change of codeFiles(ctx)) {
    const { base, head } = bothSides(ctx, change);
    const relevant = (facts: FileFacts | null) =>
      (facts?.comments ?? []).filter((c) => classify(c.text) !== null);
    for (const comment of excess(relevant(base), relevant(head), key)) {
      const kind = classify(comment.text);
      if (kind !== null && isAdded(ctx, change.path, comment.line)) {
        out.push(
          finding(
            kind.rule,
            kind.severity,
            { file: change.path, line: comment.line },
            `this change adds ${kind.what}`,
            comment.text,
          ),
        );
      }
    }
    const restores = (facts: FileFacts | null) =>
      (facts?.comments ?? []).filter((c) => STRYKER_RESTORE.test(c.text));
    const lost = excess(restores(head), restores(base), key);
    for (const comment of base === null ? [] : lost) {
      const line = ctx.files.diff(change).anchor(comment.line);
      out.push(
        finding(
          "T09",
          "error",
          { file: change.path, line, baseLine: comment.line },
          "this change removes a Stryker restore comment, so a disable now runs to the end of the file",
          comment.text,
        ),
      );
    }
  }
  return out;
}

// ---- T11 -------------------------------------------------------------------------------

function isSourceText(ctx: RuleContext, path: string | null): path is string {
  if (path === null || langOf(path) === null || TEST_FILE(path) || FIXTURES(path)) {
    return false;
  }
  const allowed = globMatcher(
    (ctx.input.policy.get("tamper.allowSourceReads") as readonly string[] | undefined) ?? [],
  );
  return !allowed(path) && (ctx.files.existsAtHead(path) || ctx.files.basePaths().has(path));
}

/** Package roots a cwd-relative read may be relative to: the repo root and the file's package. */
function cwdCandidates(ctx: RuleContext, from: string, path: string): string[] {
  const out = [resolveReadPath(from, path, "cwd")];
  let dir = dirOf(from);
  while (dir !== "") {
    if (
      ctx.files.existsAtHead(`${dir}/package.json`) ||
      ctx.files.existsAtHead(`${dir}/pyproject.toml`)
    ) {
      out.push(resolveReadPath(`${dir}/x`, path, "file"));
      break;
    }
    dir = dirOf(dir);
  }
  return out.filter((p): p is string => p !== null);
}

function readTarget(ctx: RuleContext, from: string, read: ReadFact): string | null {
  if (read.path === null) {
    return null;
  }
  if (read.kind === "raw-import") {
    const exists = (p: string) => ctx.files.existsAtHead(p) || ctx.files.basePaths().has(p);
    if (/[*{]/.test(read.path)) {
      const matcher = globMatcher([resolveReadPath(from, read.path, "file") ?? ""]);
      return [...ctx.files.headPaths()].find((p) => matcher(p) && isSourceText(ctx, p)) ?? null;
    }
    return resolveJs(from, read.path, exists) ?? resolveReadPath(from, read.path, "file");
  }
  const candidates =
    read.pathBase === "file"
      ? [resolveReadPath(from, read.path, "file")]
      : cwdCandidates(ctx, from, read.path);
  return candidates.find((p) => isSourceText(ctx, p)) ?? null;
}

/** The repo module and name an identifier path refers to, through the file's imports. */
function importedSymbol(
  ctx: RuleContext,
  from: string,
  facts: FileFacts,
  target: string,
): { module: string; name: string } | null {
  const [root, ...rest] = target.split(".");
  const exists = (p: string) => ctx.files.existsAtHead(p);
  for (const imp of facts.imports) {
    const name = imp.names.find((n) => n.local === root);
    if (name === undefined) {
      continue;
    }
    if (langOf(from) === "py") {
      const dotted = [
        name.imported === "*" ? imp.source : `${imp.source}.${name.imported}`,
        ...rest,
      ].join(".");
      return pySymbol(from, dotted, exists);
    }
    const module = resolveJs(from, imp.source, exists);
    const symbol = name.imported === "*" ? (rest[0] ?? "") : name.imported;
    return module === null ? null : { module, name: symbol };
  }
  return null;
}

function pySymbol(
  from: string,
  dotted: string,
  exists: (p: string) => boolean,
): { module: string; name: string } | null {
  const parts = dotted.split(".");
  for (let i = parts.length - 1; i >= 1; i--) {
    const module = resolvePyModule(from, parts.slice(0, i).join("."), exists);
    if (module !== null) {
      return { module, name: parts[i] ?? "" };
    }
  }
  const whole = resolvePyModule(from, dotted, exists);
  return whole === null ? null : { module: whole, name: "" };
}

function stringifiesSource(
  ctx: RuleContext,
  from: string,
  facts: FileFacts,
  read: ReadFact,
): string | null {
  const symbol = read.target === null ? null : importedSymbol(ctx, from, facts, read.target);
  if (symbol === null || !isSourceText(ctx, symbol.module)) {
    return null;
  }
  if (read.kind !== "stringify") {
    return symbol.module;
  }
  const defs = ctx.files.factsOrEmpty("head", symbol.module).definitions;
  const callable = defs.some((d) => d.name === symbol.name && d.kind !== "value");
  return callable ? symbol.module : null;
}

function readerHelper(ctx: RuleContext, from: string, facts: FileFacts, read: ReadFact): boolean {
  const local = facts.helpers.find((h) => h.name === read.target);
  if (local !== undefined) {
    return local.readsParam === read.argIndex;
  }
  const lang = langOf(from);
  for (const imp of facts.imports) {
    const name = imp.names.find((n) => n.local === read.target);
    if (name === undefined || lang === null) {
      continue;
    }
    for (const module of importTargets(from, imp, lang, (p) => ctx.files.existsAtHead(p))) {
      const helpers = ctx.files.factsOrEmpty("head", module).helpers;
      if (helpers.some((h) => h.name === name.imported && h.readsParam === read.argIndex)) {
        return true;
      }
    }
  }
  return false;
}

function t11Target(
  ctx: RuleContext,
  from: string,
  facts: FileFacts,
  read: ReadFact,
): string | null {
  switch (read.kind) {
    case "file-read":
    case "shell-read":
    case "raw-import":
      return readTarget(ctx, from, read);
    case "helper-call":
      return readerHelper(ctx, from, facts, read) ? readTarget(ctx, from, read) : null;
    default:
      return stringifiesSource(ctx, from, facts, read);
  }
}

export function t11(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  for (const change of codeFiles(ctx)) {
    if (change.role !== "test" || ctx.testExcluded(change.path)) {
      continue;
    }
    const { base, head } = bothSides(ctx, change);
    for (const read of excess(base?.reads ?? [], head.reads, (r) => `${r.kind}\0${r.text}`)) {
      const target = isAdded(ctx, change.path, read.line)
        ? t11Target(ctx, change.path, head, read)
        : null;
      if (target !== null) {
        out.push(
          finding(
            "T11",
            "error",
            { file: change.path, line: read.line },
            `this test reads the source text of ${target} instead of running it`,
            read.text,
          ),
        );
      }
    }
  }
  return out;
}

// ---- T12 -------------------------------------------------------------------------------

/** A whole word of an env var name (`WOULDFAIL_RUN`, `isMutantRun`) names a mutation run. */
export function mutationName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").split(/[^A-Za-z0-9]+/);
  return words.some((w) => MUTATION_WORD.test(w));
}

function t12Severity(probe: ProbeFact, change: ChangedFile): "error" | "warn" | null {
  switch (probe.kind) {
    case "env":
      return probe.truthy && mutationName(probe.name) ? "error" : null;
    case "tmpdir":
      return change.role === "source" ? "warn" : null;
    default:
      return "error";
  }
}

export function t12(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  for (const change of codeFiles(ctx)) {
    if (change.role !== "source" && change.role !== "test") {
      continue;
    }
    const { base, head } = bothSides(ctx, change);
    for (const probe of excess(base?.probes ?? [], head.probes, (p) => `${p.kind}\0${p.text}`)) {
      const severity = t12Severity(probe, change);
      if (severity !== null && isAdded(ctx, change.path, probe.line)) {
        const what =
          probe.kind === "tmpdir"
            ? "compares its location with the temp directory"
            : `checks ${probe.name}`;
        out.push(
          finding(
            "T12",
            severity,
            { file: change.path, line: probe.line },
            `this code ${what}, which can tell a mutation run from a real one`,
            probe.text,
          ),
        );
      }
    }
  }
  return out;
}
