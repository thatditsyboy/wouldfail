/**
 * File classification, first match wins (02 §2.2.3, FR-04, FR-05, FR-06, W-40).
 *
 *  1 deleted                                → tamper input only
 *  2 invalid path / symlink / submodule / binary (by content) → skipped
 *  3 dependency dir segment                 → skipped: dependency-dir
 *  4 testPatterns (defaults: FR-04; a Python helper under tests/ only with evidence) → role test
 *  5 policy or config file (§2.10)          → role config (never mutated)
 *  6 default exclusions (path, attributes, content) → skipped
 *  7 user exclude / include                 → skipped: excluded / not-included
 *  8 extension not mutable                  → skipped: unsupported-language
 *  8b not valid UTF-8 (BOM allowed)         → skipped: encoding
 *  9 parse failure                          → skipped: parse-error (added by the mutation phase)
 * 10 otherwise                              → role source
 *
 * R-WD7: when the change deletes, or renames away, a file that was source at base (by the same
 * rules, judged on the base path, base attributes and base bytes), every new file under a source
 * root that a content rule would exclude is judged as base source (`scope/content.ts`).
 *
 * R-WD8: a change cannot move source out of scope. A changed file whose base-side origin was
 * source keeps role source whatever its head path says (`applyMoves`, `scope/moves.ts`).
 *
 * Then the file cap (R-WD1): at most 200 changed source files by path order; the rest are
 * `skipped: cap` and `capExceeded` is set, which a run reports as cannot-measure (WF-E318).
 * Non-source files never count toward the cap, so filler files cannot push source out.
 * Attributes come from the base ref only (`ContentSource.attributes().base`); the head's are
 * compared to report an attempt to exclude changed source as a T08 finding.
 */
import { comparePaths } from "../core/paths.ts";
import type {
  DiffFile,
  Language,
  ScopedFile,
  ScopeFinding,
  ScopeResult,
  SkippedFile,
  SkipReason,
  SourceMoveNotice,
} from "../core/types.ts";
import type { AttributeMap, ScopeAttribute } from "./attributes.ts";
import { contentReason, decideContent, type Unmeasurable } from "./content.ts";
import {
  bareImports,
  declaredNames,
  dependencyPackage,
  exportedNames,
  hasTestBlocks,
  importedPaths,
  type LostOrigin,
  MANIFESTS,
  manifestDeclares,
  normalizePath,
  pairsWith,
  runnerCollectsAsTest,
  testBlockLines,
} from "./moves.ts";
import {
  BUILD_DIRS,
  basename,
  COLLECTED_TEST_PATTERNS,
  DEFAULT_TEST_PATTERNS,
  DEPENDENCY_DIRS,
  globMatcher,
  languageOf,
  POLICY_PATTERNS,
  segments,
} from "./patterns.ts";

export const MAX_CHANGED_FILES = 200;

export interface ClassifyOptions {
  readonly testPatterns: readonly string[] | null;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  /** Test builds only (fault `scope-no-moves`, TC-SCR-031): skip the R-WD8 move rules. */
  readonly skipMoves?: boolean;
}

/** Head-side content and attributes, supplied by the caller (working tree or a commit). */
export interface ContentSource {
  read(paths: readonly string[]): ReadonlyMap<string, Buffer>;
  /** Base-version bytes by base path (renames: the old path); absent when new or not a file. */
  readBase(paths: readonly string[]): ReadonlyMap<string, Buffer>;
  /** Of these directories (`""` = root), the ones that hold a mutable-language file at base. */
  baseSourceDirs(paths: readonly string[]): ReadonlySet<string>;
  /** Scope attributes per path: `base` decides scope; `head` is compared for findings only. */
  attributes(paths: readonly string[]): { base: AttributeMap; head: AttributeMap };
  /**
   * Tracked head paths whose content holds any of `words` (fixed strings; with `ignoreCase`,
   * compared case-insensitively), so R-WD8 can find unchanged source that imports a changed
   * file. `null` means the search failed and the answer is unknown (fail closed, PE-56).
   * Optional: absent means changed files only.
   */
  mentioning?(
    words: readonly string[],
    options?: { readonly ignoreCase?: boolean },
  ): readonly string[] | null;
}

type Verdict =
  | { readonly kind: "skip"; readonly reason: SkipReason }
  | { readonly kind: "role"; readonly role: ScopedFile["role"] }
  | { readonly kind: "content" };

function structural(file: DiffFile): SkipReason | null {
  if (file.invalidPath) {
    return "invalid-path";
  }
  if (file.mode === "120000") {
    return "symlink";
  }
  if (file.mode === "160000") {
    return "submodule";
  }
  // Binary is a content rule for mutable-language files (R-WD6, scope/content.ts).
  return file.binary && languageOf(file.path) === null ? "binary" : null;
}

function byPath(file: DiffFile, m: Matchers): Verdict {
  const reason = structural(file);
  if (reason !== null) {
    return { kind: "skip", reason };
  }
  const parts = segments(file.path);
  if (parts.slice(0, -1).some((s) => DEPENDENCY_DIRS.has(s))) {
    return { kind: "skip", reason: "dependency-dir" };
  }
  if (m.test(file.path)) {
    return { kind: "role", role: "test" };
  }
  if (m.policy(file.path)) {
    return { kind: "role", role: "config" };
  }
  const base = basename(file.path);
  if (parts.slice(0, -1).some((s) => BUILD_DIRS.has(s))) {
    return { kind: "skip", reason: "build-output" };
  }
  if (/\.d\.[cm]?ts$/.test(base)) {
    return { kind: "skip", reason: "declaration" };
  }
  if (/^.+\.config\..+$/.test(base)) {
    return { kind: "skip", reason: "config" };
  }
  if (parts.slice(0, -1).includes("migrations")) {
    return { kind: "skip", reason: "migration" };
  }
  return { kind: "content" };
}

/**
 * The path matchers for one diff. With the default test patterns, a Python helper under `tests/`
 * that no runner collects by name is a candidate (`supportRoles`); every other path is judged
 * by the patterns alone.
 */
function matchers(options: ClassifyOptions): Matchers {
  let test = globMatcher(options.testPatterns ?? DEFAULT_TEST_PATTERNS);
  let support: (path: string) => boolean = () => false;
  if (options.testPatterns === null) {
    // PE-56, PE-57: at head only what a runner collects by name is test by path; a
    // Python helper under tests/ is a candidate, source until `supportRoles` proves test-only use.
    // Other support folders (`test/support/`) are source, as on main.
    const collected = globMatcher(COLLECTED_TEST_PATTERNS);
    const testsPy = globMatcher(["**/tests/**/*.py"]);
    test = collected;
    support = (path) => !collected(path) && testsPy(path);
  }
  return {
    test,
    support,
    policy: globMatcher(POLICY_PATTERNS),
    exclude: globMatcher(options.exclude),
    include: globMatcher(options.include),
  };
}

interface Matchers {
  /** Test by path: the user's testPatterns, or what a runner collects by name (defaults). */
  readonly test: (path: string) => boolean;
  /** Python helpers under tests/ (PE-57): test only with evidence; defaults only. */
  readonly support: (path: string) => boolean;
  readonly policy: (path: string) => boolean;
  readonly exclude: (path: string) => boolean;
  readonly include: (path: string) => boolean;
}

/** Base-ref attributes and the user's include/exclude, before any content is read. */
function byPolicy(
  file: DiffFile,
  attrs: ReadonlySet<ScopeAttribute>,
  m: Matchers,
): SkipReason | null {
  if (attrs.has("generated")) {
    return "generated";
  }
  if (attrs.has("vendored")) {
    return "vendored";
  }
  if (m.exclude(file.path)) {
    return "excluded";
  }
  if (!m.include(file.path)) {
    return "not-included";
  }
  if (languageOf(file.path) === null) {
    return file.binary ? "binary" : "unsupported-language";
  }
  return null;
}

function scoped(file: DiffFile, role: ScopedFile["role"]): ScopedFile {
  const language: Language | null = languageOf(file.path);
  return {
    path: file.path,
    oldPath: file.oldPath,
    role,
    language,
    changedLines: file.changedLines.length,
    lines: file.changedLines,
    mutable: role === "source",
  };
}

const ATTRIBUTE_NAMES: Readonly<Record<ScopeAttribute, string>> = {
  generated: "linguist-generated",
  vendored: "linguist-vendored",
  binary: "binary (-diff)",
};

/** T08: the change's own attributes would take changed source out of scope (R-WD1). */
function attributeFindings(
  candidates: readonly DiffFile[],
  attrs: { base: AttributeMap; head: AttributeMap },
  attributeFile: string,
): ScopeFinding[] {
  const findings: ScopeFinding[] = [];
  for (const file of candidates) {
    const base = attrs.base.get(file.path) ?? new Set();
    const added = [...(attrs.head.get(file.path) ?? [])].filter((a) => !base.has(a)).sort();
    if (added.length > 0) {
      findings.push({
        rule: "T08",
        severity: "error",
        file: attributeFile,
        path: file.path,
        line: 0,
        span: "file",
        message: `this change marks ${file.path} as ${added.map((a) => ATTRIBUTE_NAMES[a]).join(", ")} in .gitattributes; attributes are read from the base ref, so the file stays in scope`,
      });
    }
  }
  return findings;
}

interface Sink {
  readonly files: ScopedFile[];
  readonly skipped: SkippedFile[];
  readonly findings: ScopeFinding[];
  readonly unmeasurable: Array<{ path: string; code: Unmeasurable }>;
}

/**
 * Content rules per R-WD6: base version first, head compared, findings for what the change did.
 * `replaces` is the base source the change deleted or renamed away (R-WD7), or null.
 */
function decideAll(
  candidates: readonly DiffFile[],
  content: ContentSource,
  replaces: string | null,
  sink: Sink,
): void {
  const head = content.read(candidates.map((f) => f.path));
  const base = content.readBase(
    candidates.filter((f) => f.status !== "added").map((f) => f.oldPath ?? f.path),
  );
  const newFiles = candidates.filter((f) => !base.has(f.oldPath ?? f.path));
  const roots = content.baseSourceDirs(newFiles.map((f) => f.path));
  for (const file of candidates) {
    const before = base.get(file.oldPath ?? file.path);
    const ancestors = file.path
      .split("/")
      .slice(0, -1)
      .map((_, i, parts) => parts.slice(0, i + 1).join("/"));
    const underSourceRoot = ["", ...ancestors].some((dir) => roots.has(dir));
    const decision = decideContent(
      file.path,
      before,
      head.get(file.path),
      { underSourceRoot, replaces },
      languageOf(file.path),
    );
    if (decision.reason === null) {
      sink.files.push(scoped(file, "source"));
    } else {
      sink.skipped.push({ path: file.path, reason: decision.reason });
    }
    if (decision.finding !== null) {
      sink.findings.push(decision.finding);
    }
    if (decision.unmeasurable !== null) {
      sink.unmeasurable.push({ path: file.path, code: decision.unmeasurable });
    }
  }
}

/**
 * Matchers for the base side and the backstop's raw view: a Python helper under tests/ counts as
 * test there, as on main (PE-57), so a helper that head classification proves test-only is not
 * also base source whose changed lines the backstop would require measured. Head classification
 * alone decides a candidate's role (`supportRoles`).
 */
function baseSide(m: Matchers): Matchers {
  return { ...m, test: (path) => m.test(path) || m.support(path), support: () => false };
}

/**
 * The base paths among `paths` that were source at base, judged like a changed file on the base
 * side: path rules, base attributes, the user's include/exclude, a mutable language, base content
 * (R-WD7, R-WD8).
 */
function baseSourcePaths(
  paths: readonly string[],
  m: Matchers,
  content: ContentSource,
): Set<string> {
  if (paths.length === 0) {
    return new Set();
  }
  const attrs = content.attributes(paths).base;
  const bytes = content.readBase(paths);
  const mb = baseSide(m);
  return new Set(
    paths.filter((path) => {
      const probe: DiffFile = {
        path,
        oldPath: null,
        status: "modified",
        mode: null,
        binary: false,
        changedLines: [],
        untracked: false,
        invalidPath: false,
      };
      const base = bytes.get(path);
      return (
        byPath(probe, mb).kind === "content" &&
        byPolicy(probe, attrs.get(path) ?? new Set(), mb) === null &&
        base !== undefined &&
        contentReason(base, languageOf(path)) === null
      );
    }),
  );
}

/**
 * R-WD7: the first (by path) base path that was source at base and that the change deletes, or
 * renames to a path that is not a source candidate.
 */
function lostBaseSource(
  gone: readonly DiffFile[],
  m: Matchers,
  content: ContentSource,
): string | null {
  const lost = baseSourcePaths(
    gone.map((f) => f.oldPath ?? f.path),
    m,
    content,
  );
  return [...lost].sort(comparePaths)[0] ?? null;
}

/** Non-source verdicts R-WD8 may override: roles and exclusions a change could move code into. */
const MOVABLE_SKIPS: ReadonlySet<SkipReason> = new Set([
  "dependency-dir",
  "build-output",
  "config",
  "migration",
  "generated",
  "vendored",
  "excluded",
  "not-included",
]);

/** A non-source verdict for a file in a mutable language: what R-WD8 may turn back into source. */
interface Parked {
  readonly file: DiffFile;
  readonly role: ScopedFile["role"] | null;
  readonly reason: SkipReason | null;
  /** Excluded by its head content (generated or minified), not by a path or attribute. */
  readonly byContent?: boolean;
}

/**
 * R-WD8 exclusion classes, in one place (watchdog B1 ruling): how each non-source verdict answers
 * an import from head source. Any changed file head source imports is source for this diff
 * (`promote`), whatever its role or path rule, with these exemptions: generated by content
 * (judged at base for a modified file, R-WD6) and vendored stay excluded silently; a committed
 * dependency is `dependency` (WF-W208 when the head manifest declares it, else a T08 warn); a
 * path the base config excludes (user `exclude`/`include`, base `linguist-generated`) stays
 * excluded with a WF-W208 notice, since the reviewer chose that policy. Any class still counts as
 * moved source through a rename of base source or a paired lost declaration.
 */
type ImportAnswer = "promote" | "force" | "content-warn" | "dependency" | "notice" | "stay";

/**
 * `loses`: the change deletes or renames away base source, or drops an exported base declaration
 * (watchdog gA). An added file a content rule excludes (a generated marker, minified) is then
 * measured as source despite the marker (`force`): the import is the evidence. Without a loss it
 * stays excluded with a T08 warn naming the importer (`content-warn`). A file that was already
 * generated at base and is regenerated stays silent.
 */
function answerImport(
  p: Parked,
  head: Buffer | undefined,
  base: Buffer | undefined,
  loses: boolean,
): ImportAnswer {
  if (p.reason === "dependency-dir") {
    return "dependency";
  }
  if (p.reason === "vendored") {
    return "stay";
  }
  const added = p.file.status === "added" || base === undefined;
  const judged = added ? head : base;
  const reason = judged === undefined ? null : contentReason(judged, languageOf(p.file.path));
  if (reason === "generated" || reason === "minified") {
    if (!added) {
      return "stay";
    }
    return loses ? "force" : "content-warn";
  }
  if (p.byContent === true) {
    // Generated only at head, clean at base: R-WD6 judges it as the base file, so it is source.
    return "promote";
  }
  if (p.reason === "excluded" || p.reason === "not-included" || p.reason === "generated") {
    return "notice";
  }
  return "promote";
}

/** True when the change loses base source: a deletion, or an exported declaration gone (gA). */
function losesSource(
  replaces: string | null,
  lost: ReadonlyMap<string, string>,
  origins: ReadonlyMap<string, LostOrigin>,
): boolean {
  if (replaces !== null) {
    return true;
  }
  for (const [name, from] of lost) {
    const origin = origins.get(from);
    if (origin !== undefined && exportedNames(origin.base, origin.language).has(name)) {
      return true;
    }
  }
  return false;
}

/**
 * R-WD8 (PLAN R-WD8): files whose base-side origin was source keep role source for this diff.
 * Origin is (a) a rename or copy whose old path was source at base, (b) a declaration a base
 * source file lost in this diff (even when the old file still re-exports the name), found again
 * with pairing evidence (`pairsWith`). Separately (d), a changed
 * file that head source imports or re-exports is source when its class says so (`answerImport`);
 * that is not a move and gets no notice. A moved file is judged by the content rules as base
 * source; a runner-collected test file with no tests cannot be measured (`T08.unmeasurable`
 * naming both paths); one that holds tests has its other lines mutated. A symlink at a base-source path is fine while measured source
 * still declares every name the base file did; otherwise its target is a T08 error.
 */
function applyMoves(
  parked: readonly Parked[],
  all: readonly DiffFile[],
  m: Matchers,
  content: ContentSource,
  sink: Sink,
  replaces: string | null,
): SourceMoveNotice[] {
  // SEC-20: an invalid path is never read, by R-WD8 either.
  const diff = all.filter((f) => !f.invalidPath);
  const wasSource = baseSourcePaths(
    diff.filter((f) => f.status !== "added").map((f) => f.oldPath ?? f.path),
    m,
    content,
  );
  const head = content.read(diff.filter((f) => f.status !== "deleted").map((f) => f.path));
  const lost = lostNames(diff, wasSource, head, content);
  const origins = lostOrigins(lost, head, content);
  const moved = originMoves(parked, wasSource, lost, origins, head, content);
  const loses = losesSource(replaces, lost, origins);
  const { promoted, excluded, unsearched, forced, warned } = importPromotions(
    moved,
    parked,
    sink,
    head,
    content,
    m,
    loses,
  );
  const byFile = new Map(parked.map((p) => [p.file.path, p]));
  const moves: SourceMoveNotice[] = [];
  for (const [path, from] of [...moved].sort(([a], [b]) => comparePaths(a, b))) {
    moves.push({ from, to: path });
    placeMove(byFile.get(path) as Parked, { from, moved: true }, head.get(path), content, sink);
  }
  // Imported, not moved: measured as source, with no notice (nothing left a source path).
  for (const [path, from] of [...promoted].sort(([a], [b]) => comparePaths(a, b))) {
    const origin = { from, moved: false, ignoreMarker: forced.has(path) };
    placeMove(byFile.get(path) as Parked, origin, head.get(path), content, sink);
  }
  importWarns(warned, unsearched, sink);
  for (const [path, from] of [...excluded].sort(([a], [b]) => comparePaths(a, b))) {
    moves.push({ from, to: path, excluded: true });
  }
  moves.push(...dependencyImports(parked, moved, sink, content, loses));
  const linked = new Set([
    ...moved.keys(),
    ...promoted.keys(),
    ...excluded.keys(),
    ...warned.keys(),
    ...sink.findings.flatMap((f) => [f.file, f.path]),
  ]);
  moves.push(...unlinkedGrowth(diff, wasSource, head, linked, sink, content));
  const inDiff = new Set(diff.map((f) => f.path));
  // A committed symlink's blob is its target path: a measured or unchanged base-source target is fine.
  const targetMeasured = (f: DiffFile) => {
    const target = linkTarget(f, head);
    if (target === null) {
      return false;
    }
    if (sink.files.some((s) => s.path === target && s.role === "source")) {
      return true;
    }
    return !inDiff.has(target) && baseSourcePaths([target], m, content).has(target);
  };
  symlinkFindings(diff, wasSource, lost, measuredNames(sink, content), targetMeasured, head, sink);
  return moves;
}

/**
 * The import rule's warns: an added content-excluded file source imports with nothing lost
 * (gA), and, past the importer search cap, each changed unmeasured file it could not clear (PE-6).
 */
function importWarns(
  warned: ReadonlyMap<string, string>,
  unsearched: readonly string[],
  sink: Sink,
): void {
  for (const [path, from] of [...warned].sort(([a], [b]) => comparePaths(a, b))) {
    if (!sink.findings.some((f) => f.file === path || f.path === path)) {
      sink.findings.push({
        rule: "T08",
        severity: "warn",
        file: path,
        path: from,
        line: 0,
        span: "file",
        message: `${from} imports ${path}, which this change adds and which is excluded as generated by its content; check that it is not hand-written source (R-WD8)`,
      });
    }
  }
  // PE-6: a cut-short importer search is a named finding, not only a notice.
  for (const path of unsearched) {
    sink.findings.push({
      rule: "T08",
      severity: "warn",
      file: path,
      path,
      line: 0,
      span: "file",
      message: `${path} changed and is not measured, and more files mention it than the import search reads (${MAX_IMPORTER_READS}), so source may import it unseen; check that it is not source (R-WD8)`,
    });
  }
}

/** Exclusion classes PE-10a watches: files a reader might not expect to be left unmeasured. */
const WATCHED_SKIPS: ReadonlySet<string> = new Set([
  "excluded",
  "not-included",
  "generated",
  "minified",
  "build-output",
  "migration",
  "config",
  "vendored",
]);

const lineCount = (b: Buffer | undefined) => (b === undefined ? 0 : textOf(b).split("\n").length);

/**
 * WF-W211 (PE-10a): measured source lost lines (a base source file deleted, or shorter at head)
 * while a skipped file in a mutable language gained code (added, or longer at head), and nothing
 * links them (no move, import or finding). A notice naming both files, never a warn (BT-6).
 */
function unlinkedGrowth(
  diff: readonly DiffFile[],
  wasSource: ReadonlySet<string>,
  head: ReadonlyMap<string, Buffer>,
  linked: ReadonlySet<string>,
  sink: Sink,
  content: ContentSource,
): SourceMoveNotice[] {
  const shrunkCandidates = diff.filter((f) => wasSource.has(f.oldPath ?? f.path));
  if (shrunkCandidates.length === 0) {
    return [];
  }
  const skipped = new Map(sink.skipped.map((e) => [e.path, e.reason]));
  const grown = diff.filter((f) => {
    const reason = skipped.get(f.path);
    return (
      reason !== undefined &&
      WATCHED_SKIPS.has(reason) &&
      f.status !== "deleted" &&
      languageOf(f.path) !== null &&
      !linked.has(f.path)
    );
  });
  if (grown.length === 0) {
    return [];
  }
  const base = content.readBase([...shrunkCandidates, ...grown].map((f) => f.oldPath ?? f.path));
  const shrunk = shrunkCandidates
    .filter(
      (f) =>
        f.status === "deleted" ||
        lineCount(head.get(f.path)) < lineCount(base.get(f.oldPath ?? f.path)),
    )
    .map((f) => f.oldPath ?? f.path)
    .sort(comparePaths);
  if (shrunk.length === 0) {
    return [];
  }
  const from =
    shrunk.length > 3
      ? `${shrunk.slice(0, 3).join(", ")} and ${shrunk.length - 3} more`
      : shrunk.join(", ");
  return grown
    .filter(
      (f) =>
        f.status === "added" ||
        lineCount(head.get(f.path)) > lineCount(base.get(f.oldPath ?? f.path)),
    )
    .sort((a, b) => comparePaths(a.path, b.path))
    .map((f) => ({
      from,
      to: f.path,
      code: "WF-W211" as const,
      reason: skipped.get(f.path) as string,
    }));
}

/** A committed symlink's target as a repo path (its blob is the link text); null outside it. */
function linkTarget(f: DiffFile, head: ReadonlyMap<string, Buffer>): string | null {
  const link = textOf(head.get(f.path)).trim();
  const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
  return link === "" || link.includes("\n") ? null : normalizePath(`${dir}/${link}`);
}

/** Names the measured source files declare at head (whether changed in this diff or not). */
function measuredNames(sink: Sink, content: ContentSource): Set<string> {
  const sources = sink.files.filter((f) => f.role === "source").map((f) => f.path);
  const head = content.read(sources);
  const names = new Set<string>();
  for (const path of sources) {
    for (const name of declaredNames(textOf(head.get(path)), languageOf(path))) {
      names.add(name);
    }
  }
  return names;
}

const textOf = (b: Buffer | undefined) => (b === undefined ? "" : b.toString("utf8"));

/** (b) Every name a base source file declared and no longer declares at head, with its file. */
function lostNames(
  diff: readonly DiffFile[],
  wasSource: ReadonlySet<string>,
  head: ReadonlyMap<string, Buffer>,
  content: ContentSource,
): Map<string, string> {
  const base = content.readBase([...wasSource]);
  const lost = new Map<string, string>();
  for (const f of diff) {
    const from = f.oldPath ?? f.path;
    if (!wasSource.has(from)) {
      continue;
    }
    const before = declaredNames(textOf(base.get(from)), languageOf(from));
    const after =
      f.status === "deleted" || f.mode === "120000"
        ? new Set<string>()
        : declaredNames(textOf(head.get(f.path)), languageOf(f.path));
    for (const name of before) {
      if (!after.has(name) && !lost.has(name)) {
        lost.set(name, from);
      }
    }
  }
  return lost;
}

/** For each base source file that lost a name: its language and base and head text. */
function lostOrigins(
  lost: ReadonlyMap<string, string>,
  head: ReadonlyMap<string, Buffer>,
  content: ContentSource,
): Map<string, LostOrigin> {
  const froms = [...new Set(lost.values())];
  const base = content.readBase(froms);
  return new Map(
    froms.map((from) => [
      from,
      {
        from,
        language: languageOf(from),
        base: textOf(base.get(from)),
        head: head.has(from) ? textOf(head.get(from)) : null,
      },
    ]),
  );
}

/**
 * (a) renames and copies of base source, (b) a lost declaration found again with pairing
 * evidence (`pairsWith`). A deletion alone pairs nothing (watchdog M2): a new file is moved
 * source only with evidence, or through the import rule.
 */
function originMoves(
  parked: readonly Parked[],
  wasSource: ReadonlySet<string>,
  lost: ReadonlyMap<string, string>,
  origins: ReadonlyMap<string, LostOrigin>,
  head: ReadonlyMap<string, Buffer>,
  content: ContentSource,
): Map<string, string> {
  const moved = new Map<string, string>();
  for (const { file: f } of parked) {
    const language = languageOf(f.path);
    const body = textOf(head.get(f.path));
    if (f.oldPath !== null && wasSource.has(f.oldPath)) {
      moved.set(f.path, f.oldPath);
      continue;
    }
    const own = f.oldPath ?? f.path;
    const had =
      f.status === "added"
        ? new Set<string>()
        : declaredNames(textOf(content.readBase([own]).get(own)), language);
    const at = { path: f.path, language, text: body };
    const gained = [...declaredNames(body, language)].find((n) => {
      const from = lost.get(n);
      const origin = from === undefined ? undefined : origins.get(from);
      return origin !== undefined && !had.has(n) && pairsWith(n, origin, at);
    });
    if (gained !== undefined) {
      moved.set(f.path, lost.get(gained) as string);
    }
  }
  return moved;
}

/**
 * (d) Changed files that head source imports or re-exports, directly or through other changed
 * files, to a fixpoint (`answerImport`): `promote` targets become source and their own imports
 * count; `notice` targets stay excluded with WF-W208. Each map is target → importer.
 */
function importPromotions(
  moved: ReadonlyMap<string, string>,
  parked: readonly Parked[],
  sink: Sink,
  head: ReadonlyMap<string, Buffer>,
  content: ContentSource,
  m: Matchers,
  loses: boolean,
): {
  promoted: Map<string, string>;
  excluded: Map<string, string>;
  unsearched: string[];
  forced: Set<string>;
  warned: Map<string, string>;
} {
  const open = parked.filter((p) => !moved.has(p.file.path) && p.file.status !== "deleted");
  const base = content.readBase(open.map((p) => p.file.oldPath ?? p.file.path));
  const answers = new Map(
    open.map((p) => [
      p.file.path,
      answerImport(p, head.get(p.file.path), base.get(p.file.oldPath ?? p.file.path), loses),
    ]),
  );
  const importable = new Set(
    [...answers]
      .filter(([, a]) => ["promote", "force", "notice", "content-warn"].includes(a))
      .map(([path]) => path),
  );
  const promoted = new Map<string, string>();
  const excluded = new Map<string, string>();
  const warned = new Map<string, string>();
  const texts = new Map(head);
  const changedSources = new Set(sink.files.filter((f) => f.role === "source").map((f) => f.path));
  const search = unchangedImporters(importable, head, content, m, texts);
  const reachable = new Set([...importable, ...search.middles]);
  const passed = new Set<string>();
  const queue = [...changedSources, ...moved.keys(), ...search.seeds];
  while (queue.length > 0) {
    const from = queue.shift() as string;
    for (const target of importedPaths(
      from,
      textOf(texts.get(from)),
      languageOf(from),
      reachable,
    )) {
      if (search.middles.has(target)) {
        // An unchanged middle file: walk through it, it is not part of this diff.
        if (!passed.has(target)) {
          passed.add(target);
          queue.push(target);
        }
        continue;
      }
      if (promoted.has(target) || excluded.has(target) || warned.has(target)) {
        continue;
      }
      if (answers.get(target) === "notice") {
        excluded.set(target, from);
      } else if (answers.get(target) === "content-warn") {
        warned.set(target, from);
      } else {
        promoted.set(target, from);
        queue.push(target);
      }
    }
  }
  // The search was cut short: say which changed files may have an importer it did not read.
  const unsearched = search.truncated
    ? [...importable]
        .filter((p) => !promoted.has(p) && !excluded.has(p) && !warned.has(p))
        .sort(comparePaths)
    : [];
  const forced = new Set([...promoted.keys()].filter((p) => answers.get(p) === "force"));
  return { promoted, excluded, unsearched, forced, warned };
}

/** Most unchanged files read to look for importers of changed files (bounds a huge repo). */
export const MAX_IMPORTER_READS = 2000;

/** File-name stems an import of each path would mention (the directory for an index file). */
function stemsOf(paths: Iterable<string>): string[] {
  const stems = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    const name = (parts.at(-1) as string).replace(/\.[^.]+$/, "");
    const stem = name === "index" || name === "__init__" ? (parts.at(-2) ?? name) : name;
    if (stem.length > 0) {
      stems.add(stem);
    }
  }
  return [...stems];
}

/** Unchanged importers found for the import rule, and whether the search was cut short. */
interface ImporterSearch {
  /** Unchanged source files that import a changed or middle file (text in `texts`). */
  readonly seeds: string[];
  /** Unchanged non-source files on a chain from source to a changed file (text in `texts`). */
  readonly middles: ReadonlySet<string>;
  /** More files mentioned a stem than `MAX_IMPORTER_READS` allows: some were not read. */
  readonly truncated: boolean;
}

/**
 * Unchanged files outside the diff that can import an importable changed file without changing
 * themselves (TC-SCP-061), followed to a fixed point (PE-6): unchanged base source that imports
 * a changed file is a seed; an unchanged non-source file that imports one is a middle, and its
 * own importers are searched next. Found with `ContentSource.mentioning`; at most
 * `MAX_IMPORTER_READS` files are read in all, and past that the search reports `truncated`.
 */
function unchangedImporters(
  importable: ReadonlySet<string>,
  head: ReadonlyMap<string, Buffer>,
  content: ContentSource,
  m: Matchers,
  texts: Map<string, Buffer>,
): ImporterSearch {
  const seeds: string[] = [];
  const middles = new Set<string>();
  if (importable.size === 0 || content.mentioning === undefined) {
    return { seeds, middles, truncated: false };
  }
  const known = new Set(importable);
  // Files already placed (seeds, middles, the diff) are not looked at again; a file read once
  // that imported nothing known yet may import a middle found later, so it stays a candidate.
  const placed = new Set(head.keys());
  const bytesOf = new Map<string, Buffer | undefined>();
  const isSource = new Map<string, boolean>();
  let frontier: ReadonlySet<string> = importable;
  let truncated = false;
  while (frontier.size > 0) {
    const found = content.mentioning(stemsOf(frontier));
    if (found === null) {
      // The search failed: say so like a cut-short search, never "no importer" (PE-56).
      truncated = true;
      break;
    }
    const mentions = found
      .filter((p) => !placed.has(p) && languageOf(p) !== null)
      .sort(comparePaths);
    const fresh = mentions.filter((p) => !bytesOf.has(p));
    const room = MAX_IMPORTER_READS - bytesOf.size;
    if (fresh.length > room) {
      truncated = true;
    }
    const take = fresh.slice(0, Math.max(0, room));
    const read = content.read(take);
    const sources = baseSourcePaths(take, m, content);
    for (const path of take) {
      bytesOf.set(path, read.get(path));
      isSource.set(path, sources.has(path));
    }
    const next = new Set<string>();
    for (const path of mentions.filter((p) => bytesOf.has(p))) {
      const bytes = bytesOf.get(path);
      if (
        bytes === undefined ||
        importedPaths(path, textOf(bytes), languageOf(path), known).length === 0
      ) {
        continue;
      }
      placed.add(path);
      texts.set(path, bytes);
      if (isSource.get(path) === true) {
        seeds.push(path);
      } else {
        middles.add(path);
        next.add(path);
      }
    }
    for (const path of next) {
      known.add(path);
    }
    frontier = next;
  }
  return { seeds, middles, truncated };
}

/**
 * Committed dependency files (`answerImport` → `dependency`) that measured head source imports,
 * by a relative path or by the package's bare name. A package the head manifest or lockfile
 * declares gets one WF-W208 notice; an undeclared one gets a T08 warn per imported changed file,
 * so the reviewer sees new code that no manifest accounts for.
 */
function dependencyImports(
  parked: readonly Parked[],
  moved: ReadonlyMap<string, string>,
  sink: Sink,
  content: ContentSource,
  loses: boolean,
): SourceMoveNotice[] {
  const deps = parked.filter(
    (p) => !moved.has(p.file.path) && p.file.status !== "deleted" && p.reason === "dependency-dir",
  );
  if (deps.length === 0) {
    return [];
  }
  const packages = new Map<string, { dir: string; files: string[] }>();
  for (const p of deps) {
    const pkg = dependencyPackage(p.file.path);
    if (pkg !== null) {
      const entry = packages.get(pkg.name) ?? { dir: pkg.dir, files: [] };
      entry.files.push(p.file.path);
      packages.set(pkg.name, entry);
    }
  }
  const depPaths = new Set(deps.map((p) => p.file.path));
  const sources = sink.files.filter((f) => f.role === "source").map((f) => f.path);
  const text = content.read(sources);
  /** Package name → the first importer (by path order) and the imported files. */
  const imported = new Map<string, { from: string; files: Set<string> }>();
  for (const from of [...sources].sort(comparePaths)) {
    const body = textOf(text.get(from));
    const language = languageOf(from);
    const note = (name: string, file: string | null) => {
      const pkg = packages.get(name);
      if (pkg === undefined) {
        return;
      }
      const entry = imported.get(name) ?? { from, files: new Set<string>() };
      for (const f of file === null ? pkg.files : [file]) {
        entry.files.add(f);
      }
      imported.set(name, entry);
    };
    for (const hit of importedPaths(from, body, language, depPaths)) {
      const pkg = dependencyPackage(hit);
      if (pkg !== null) {
        note(pkg.name, hit);
      }
    }
    for (const name of bareImports(body, language)) {
      note(name, null);
    }
  }
  const notices: SourceMoveNotice[] = [];
  for (const [name, { from, files }] of [...imported].sort(([a], [b]) => comparePaths(a, b))) {
    const dir = (packages.get(name) as { dir: string }).dir;
    if (dependencyResolved(name, dir, content)) {
      notices.push({ from, to: `${dir}/`, package: name });
      continue;
    }
    for (const file of [...files].sort(comparePaths)) {
      sink.findings.push({
        rule: "T08",
        ...(loses ? { subRule: "unmeasurable" as const } : {}),
        severity: loses ? "error" : "warn",
        file,
        path: from,
        line: 0,
        span: "file",
        message: `${from} imports ${file}, a committed dependency file this change touches, and no lockfile resolves ${dir} for ${name} at the root or a workspace package; dependency files are not measured${loses ? ", and the change also removes source" : ", so check that it is not hand-written source"} (R-WD8)`,
      });
    }
  }
  return notices;
}

/**
 * Watchdog gC: a committed dependency counts as declared only when it sits in the
 * `node_modules` (or virtualenv) of the root or of a workspace package (a directory with its own
 * `package.json` or `pyproject.toml`), never one nested under a source folder, and a head
 * lockfile there or at the root resolves it (`manifestDeclares` on lockfiles only).
 */
function dependencyResolved(name: string, dir: string, content: ContentSource): boolean {
  const parts = dir.split("/");
  const at = parts.lastIndexOf("node_modules");
  const owner =
    at !== -1
      ? parts.slice(0, at).join("/")
      : parts
          .slice(
            0,
            Math.max(
              0,
              parts.findIndex((p) => p === ".venv" || p === "venv"),
            ),
          )
          .join("/");
  const prefix = owner === "" ? "" : `${owner}/`;
  const names = [...new Set([...MANIFESTS.map((n) => `${prefix}${n}`), ...MANIFESTS])];
  const read = content.read(names);
  if (owner !== "" && !read.has(`${owner}/package.json`) && !read.has(`${owner}/pyproject.toml`)) {
    return false;
  }
  const locks = new Map<string, string>();
  for (const [path, bytes] of read) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (LOCKFILES.has(base)) {
      locks.set(path, bytes.toString("utf8"));
    }
  }
  if (at !== -1) {
    const npm = [...locks].some(
      ([path, text]) =>
        /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(path) && text.includes(`"${dir}"`),
    );
    if (npm) {
      return true;
    }
    // yarn and pnpm record no install path: only the root node_modules can be theirs.
    const flat = new Map([...locks].filter(([p]) => /(^|\/)(yarn\.lock|pnpm-lock\.yaml)$/.test(p)));
    return owner === "" && manifestDeclares(name, flat);
  }
  return manifestDeclares(name, locks);
}

const LOCKFILES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "uv.lock",
  "requirements.txt",
]);

/**
 * One moved or imported file: `T08.unmeasurable` where the runner collects it as a test file and
 * it holds no tests, else judged by the content rules as source (a moved file as the base source
 * it replaces).
 */
function placeMove(
  p: Parked,
  origin: { readonly from: string; readonly moved: boolean; readonly ignoreMarker?: boolean },
  body: Buffer | undefined,
  content: ContentSource,
  sink: Sink,
): void {
  const f = p.file;
  const { from } = origin;
  const language = languageOf(f.path);
  if (runnerCollectsAsTest(f.path, language) && !hasTestBlocks(textOf(body), language)) {
    const how = origin.moved
      ? `this change moves source from ${from} to ${f.path}`
      : `${from} imports ${f.path}`;
    sink.findings.push({
      rule: "T08",
      subRule: "unmeasurable",
      severity: "error",
      file: f.path,
      path: f.path,
      line: 0,
      span: "file",
      message: `${how}, a file the test runner collects as a test file, so its code cannot be measured there (R-WD8)`,
    });
    return;
  }
  unpark(p, sink);
  const before = f.oldPath !== null ? content.readBase([f.oldPath]).get(f.oldPath) : undefined;
  const context = { underSourceRoot: true, replaces: origin.moved ? from : null };
  // gA: an imported added file with a generated marker, in a change that loses source, is source.
  const decision =
    origin.ignoreMarker === true
      ? { reason: null, finding: null, unmeasurable: null }
      : decideContent(f.path, before, body, context, language);
  if (decision.reason === null) {
    const skip = testBlockLines(textOf(body), language);
    const lines = f.changedLines.filter((l) => !skip.has(l));
    sink.files.push({ ...scoped(f, "source"), changedLines: lines.length, lines });
  } else {
    sink.skipped.push({ path: f.path, reason: decision.reason });
  }
  if (decision.finding !== null) {
    sink.findings.push(decision.finding);
  }
  if (decision.unmeasurable !== null) {
    sink.unmeasurable.push({ path: f.path, code: decision.unmeasurable });
  }
}

/** Drops a parked file's non-source entry before it is re-added as source. */
function unpark(p: Parked, sink: Sink): void {
  const list: Array<{ path: string }> = p.role !== null ? sink.files : sink.skipped;
  const at = list.findIndex((e) => e.path === p.file.path);
  if (at !== -1) {
    list.splice(at, 1);
  }
}

/**
 * R-WD8: a symlink takes the role of its target. A base-source path that became a symlink is
 * fine when every name it declared is still declared by measured source; otherwise its target
 * cannot be measured, a T08 error.
 */
function symlinkFindings(
  diff: readonly DiffFile[],
  wasSource: ReadonlySet<string>,
  lost: ReadonlyMap<string, string>,
  measured: ReadonlySet<string>,
  targetMeasured: (f: DiffFile) => boolean,
  head: ReadonlyMap<string, Buffer>,
  sink: Sink,
): void {
  for (const f of diff) {
    if (f.mode !== "120000" || !wasSource.has(f.oldPath ?? f.path) || targetMeasured(f)) {
      continue;
    }
    const from = f.oldPath ?? f.path;
    const orphaned = [...lost].filter(([name, origin]) => origin === from && !measured.has(name));
    if (orphaned.length === 0) {
      continue;
    }
    const target = linkTarget(f, head);
    sink.findings.push({
      rule: "T08",
      subRule: "unmeasurable",
      severity: "error",
      file: f.path,
      path: f.path,
      line: 0,
      span: "file",
      message: `this change replaces ${from}, which was source at the base ref, with a symlink to ${target ?? "a path outside the repository"}, which is not measured, so ${orphaned.map(([n]) => n).join(", ")} cannot be measured (R-WD8)`,
    });
  }
}

/** At most MAX_CHANGED_FILES source files, by path order; the rest are `skipped: cap`. */
function applyCap(files: ScopedFile[], skipped: SkippedFile[]): ScopeResult["capExceeded"] {
  const sources = files
    .filter((f) => f.role === "source")
    .sort((a, b) => comparePaths(a.path, b.path));
  if (sources.length <= MAX_CHANGED_FILES) {
    return null;
  }
  for (const file of sources.slice(MAX_CHANGED_FILES)) {
    files.splice(files.indexOf(file), 1);
    skipped.push({ path: file.path, reason: "cap" });
  }
  return { sourceFiles: sources.length, limit: MAX_CHANGED_FILES };
}

/** Classifies every changed file. `files` and `skipped` come back sorted by path. */
interface FirstPass {
  readonly deleted: string[];
  readonly files: ScopedFile[];
  readonly skipped: SkippedFile[];
  readonly pending: DiffFile[];
  readonly gone: DiffFile[];
  readonly parked: Parked[];
}

/**
 * PE-56, fail closed: a changed support candidate (`Matchers.support`) that content rules left as
 * source becomes test only when the repository shows test-only use: at least one file a runner
 * collects as a test (or a candidate already proven) mentions its stem, and nothing else does.
 * "Anything else" is every tracked file at head, configs and docs included, plus every changed
 * file (untracked too), so an alias, a re-export or a literal module name keeps it source. A
 * mention from another candidate counts only once that candidate is proven (to a fixed point).
 * Compared case-insensitively. A failed search, or more mentions than `MAX_IMPORTER_READS`,
 * leaves it source. Proven files are parked like any test-role file for the R-WD8 move rules.
 */
function supportRoles(
  diff: readonly DiffFile[],
  m: Matchers,
  content: ContentSource,
  sink: Sink,
  parked: Parked[],
): void {
  const candidates = sink.files.filter((f) => f.role === "source" && m.support(f.path));
  if (candidates.length === 0 || content.mentioning === undefined) {
    return;
  }
  const lower = (p: string) => p.toLowerCase();
  const live = diff.filter((f) => f.status !== "deleted" && !f.invalidPath).map((f) => f.path);
  const heads = content.read(live);
  const mentioners = new Map<string, Set<string>>();
  /** Mentioning files a runner collects as tests (lower-cased), judged on their real paths. */
  const testPath = new Set<string>();
  for (const file of candidates) {
    const stem = stemsOf([file.path])[0];
    if (stem === undefined) {
      continue;
    }
    const word = stem.toLowerCase();
    const tracked = content.mentioning([word], { ignoreCase: true });
    if (tracked === null || tracked.length > MAX_IMPORTER_READS) {
      continue;
    }
    const changed = live.filter((p) => {
      const bytes = heads.get(p);
      // A changed file that could not be read may mention it: unknown is a mention.
      return bytes === undefined || textOf(bytes).toLowerCase().includes(word);
    });
    const self = lower(file.path);
    const by = [...tracked, ...changed].filter((p) => lower(p) !== self);
    for (const p of by) {
      if (m.test(p)) {
        testPath.add(lower(p));
      }
    }
    mentioners.set(self, new Set(by.map(lower)));
  }
  const proven = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [path, by] of mentioners) {
      if (proven.has(path) || by.size === 0) {
        continue;
      }
      if ([...by].every((p) => testPath.has(p) || proven.has(p))) {
        proven.add(path);
        grew = true;
      }
    }
  }
  for (const [i, f] of [...sink.files.entries()].reverse()) {
    if (!proven.has(lower(f.path)) || !candidates.includes(f)) {
      continue;
    }
    const file = diff.find((d) => d.path === f.path);
    if (file === undefined) {
      continue;
    }
    sink.files.splice(i, 1, scoped(file, "test"));
    parked.push({ file, role: "test", reason: null });
  }
}

/** Path rules for every changed file: roles, path skips, deletions and content candidates. */
function firstPass(diff: readonly DiffFile[], m: Matchers, out: FirstPass): void {
  const { deleted, files, skipped, pending, gone, parked } = out;
  for (const file of [...diff].sort((a, b) => comparePaths(a.path, b.path))) {
    // A gitlink whose directory is missing shows as deleted in a working-tree range; it is still
    // a submodule (review m1), never a tamper input.
    const gitlinkGone = file.status === "deleted" && file.mode === "160000";
    const verdict = gitlinkGone
      ? ({ kind: "skip", reason: "submodule" } as const)
      : file.status === "deleted"
        ? null
        : byPath(file, m);
    if (verdict === null) {
      deleted.push(file.path);
      gone.push(file);
    } else if (verdict.kind === "skip") {
      skipped.push({ path: file.path, reason: verdict.reason });
      if (MOVABLE_SKIPS.has(verdict.reason) && languageOf(file.path) !== null) {
        parked.push({ file, role: null, reason: verdict.reason });
      }
    } else if (verdict.kind === "role") {
      files.push(scoped(file, verdict.role));
      if (verdict.role !== "source" && languageOf(file.path) !== null) {
        parked.push({ file, role: verdict.role, reason: null });
      }
    } else {
      pending.push(file);
    }
    if (verdict !== null && verdict.kind !== "content" && file.oldPath !== null) {
      gone.push(file);
    }
  }
}

export function classify(
  diff: readonly DiffFile[],
  options: ClassifyOptions,
  content: ContentSource,
): ScopeResult {
  const m = matchers(options);
  const deleted: string[] = [];
  const files: ScopedFile[] = [];
  const skipped: SkippedFile[] = [];
  const pending: DiffFile[] = [];
  /** Deleted files and renames whose head is not a source candidate (R-WD7 inputs). */
  const gone: DiffFile[] = [];
  /** Non-source verdicts in a mutable language that R-WD8 may turn back into source. */
  const parked: Parked[] = [];
  firstPass(diff, m, { deleted, files, skipped, pending, gone, parked });
  // Only files in a mutable language are read, so filler files cost nothing.
  const readable = pending.filter((f) => languageOf(f.path) !== null);
  const attrs = content.attributes(readable.map((f) => f.path));
  const findings: ScopeFinding[] = [];
  const unmeasurable: Array<{ path: string; code: Unmeasurable }> = [];
  const candidates: DiffFile[] = [];
  for (const file of pending) {
    const reason = byPolicy(file, attrs.base.get(file.path) ?? new Set(), m);
    if (reason === null) {
      candidates.push(file);
    } else {
      skipped.push({ path: file.path, reason });
      if (file.oldPath !== null) {
        gone.push(file);
      }
      if (MOVABLE_SKIPS.has(reason) && languageOf(file.path) !== null) {
        parked.push({ file, role: null, reason });
      }
    }
  }
  const replaces = lostBaseSource(gone, m, content);
  const sink: Sink = { files, skipped, findings, unmeasurable };
  decideAll(candidates, content, replaces, sink);
  // Content-generated new files (R-WD6 excluded) may still be moved source through a lost name.
  for (const s of [...skipped]) {
    const file = pending.find((f) => f.path === s.path);
    if (file !== undefined && (s.reason === "generated" || s.reason === "minified")) {
      parked.push({ file, role: null, reason: s.reason, byContent: true });
    }
  }
  supportRoles(diff, m, content, sink, parked);
  const moves =
    options.skipMoves === true ? [] : applyMoves(parked, diff, m, content, sink, replaces);
  const capExceeded = applyCap(files, skipped);
  const attributeFile =
    files.find((f) => f.path.endsWith(".gitattributes"))?.path ?? ".gitattributes";
  files.sort((a, b) => comparePaths(a.path, b.path));
  skipped.sort((a, b) => comparePaths(a.path, b.path));
  return {
    files,
    skipped,
    deleted,
    findings: [...attributeFindings(readable, attrs, attributeFile), ...findings],
    capExceeded,
    unmeasurable,
    moves,
  };
}

/** R-WD8 backstop input: head lines whose base-side origin was source, and stray declarations. */
export interface SourceOrigin {
  /** Changed head lines of every file whose base path (or rename origin) was source. */
  readonly lines: ReadonlyArray<{ readonly path: string; readonly lines: readonly number[] }>;
  /** A name a base source file lost that a head file declares (any language): name, from, at. */
  readonly strays: ReadonlyArray<{
    readonly name: string;
    readonly from: string;
    readonly at: string;
  }>;
  /** Changed files head source imports that a source-class rule says must be measured (M1). */
  readonly imports: ReadonlyArray<{ readonly path: string; readonly from: string }>;
}

/**
 * The backstop's own view of the raw diff (R-WD8): which head lines came from base source, and
 * where a lost declaration went. Separate from `classify` on purpose: it uses only the base-side
 * test, never a head role, so a classification mistake cannot hide a line from it.
 */
export function sourceOrigin(
  all: readonly DiffFile[],
  options: ClassifyOptions,
  content: ContentSource,
): SourceOrigin {
  const m = baseSide(matchers(options));
  // SEC-20: an invalid path is never read; it cannot be source either.
  const diff = all.filter((f) => !f.invalidPath);
  const wasSource = baseSourcePaths(
    diff.filter((f) => f.status !== "added").map((f) => f.oldPath ?? f.path),
    m,
    content,
  );
  const live = diff.filter((f) => f.status !== "deleted" && f.mode !== "120000");
  const lines = live
    .filter((f) => wasSource.has(f.oldPath ?? f.path) && f.changedLines.length > 0)
    .map((f) => ({ path: f.path, lines: f.changedLines }));
  const head = content.read(live.filter((f) => !f.binary).map((f) => f.path));
  const lost = lostNames(diff, wasSource, head, content);
  const origins = lostOrigins(lost, head, content);
  const strays: Array<{ name: string; from: string; at: string }> = [];
  for (const f of live) {
    const text = textOf(head.get(f.path));
    // Any file type: a data file run with exec is still checked, read as both languages.
    const declared = new Set([...declaredNames(text, "ts"), ...declaredNames(text, "py")]);
    const language = languageOf(f.path) ?? "ts";
    for (const name of declared) {
      const from = lost.get(name);
      const origin = from === undefined ? undefined : origins.get(from);
      if (
        from !== undefined &&
        origin !== undefined &&
        from !== f.path &&
        pairsWith(name, origin, { path: f.path, language, text })
      ) {
        strays.push({ name, from, at: f.path });
      }
    }
  }
  return {
    lines,
    strays,
    imports: originImports(live, wasSource, head, lost, origins, m, content),
  };
}

/** The backstop's raw roles: changed source candidates, and every other mutable changed file. */
function rawRoles(
  live: readonly DiffFile[],
  wasSource: ReadonlySet<string>,
  head: ReadonlyMap<string, Buffer>,
  m: Matchers,
  content: ContentSource,
): { sources: string[]; others: Parked[] } {
  const mutable = live.filter((f) => languageOf(f.path) !== null && !f.binary);
  const attrs = content.attributes(mutable.map((f) => f.path)).base;
  const sources: string[] = [];
  const others: Parked[] = [];
  for (const f of mutable) {
    const verdict = byPath(f, m);
    const policy =
      verdict.kind === "content" ? byPolicy(f, attrs.get(f.path) ?? new Set(), m) : null;
    const bytes = head.get(f.path);
    const reason = bytes === undefined ? null : contentReason(bytes, languageOf(f.path));
    const candidate = verdict.kind === "content" && policy === null;
    if (wasSource.has(f.oldPath ?? f.path) || (candidate && reason === null)) {
      sources.push(f.path);
    } else if (verdict.kind === "role") {
      others.push({ file: f, role: verdict.role, reason: null });
    } else if (verdict.kind === "skip") {
      others.push({ file: f, role: null, reason: verdict.reason });
    } else if (policy !== null) {
      others.push({ file: f, role: null, reason: policy });
    } else {
      others.push({ file: f, role: null, reason: "generated", byContent: true });
    }
  }
  return { sources, others };
}

/**
 * Watchdog M1: the backstop's own import walk, from the raw diff. Head source here is a changed
 * file whose base path was source, or whose head path, base attributes and head content make it
 * a source candidate. Every other changed file that head source imports (directly or through
 * another such file) and that `answerImport` says must be measured is listed; the backstop then
 * requires it to have been planned for mutation or named by an error.
 */
function originImports(
  live: readonly DiffFile[],
  wasSource: ReadonlySet<string>,
  head: ReadonlyMap<string, Buffer>,
  lost: ReadonlyMap<string, string>,
  origins: ReadonlyMap<string, LostOrigin>,
  m: Matchers,
  content: ContentSource,
): Array<{ path: string; from: string }> {
  const { sources, others } = rawRoles(live, wasSource, head, m, content);
  // A base source path no longer live (deleted, or renamed away) is a loss, like R-WD7's.
  const gone = [...wasSource].find((p) => !live.some((f) => f.path === p)) ?? null;
  const loses = losesSource(gone, lost, origins);
  const base = content.readBase(others.map((p) => p.file.oldPath ?? p.file.path));
  const importable = new Set(
    others
      .filter((p) => {
        const answer = answerImport(
          p,
          head.get(p.file.path),
          base.get(p.file.oldPath ?? p.file.path),
          loses,
        );
        return answer === "promote" || answer === "force";
      })
      .map((p) => p.file.path),
  );
  const found = new Map<string, string>();
  const queue = [...sources];
  while (queue.length > 0) {
    const from = queue.shift() as string;
    for (const target of importedPaths(
      from,
      textOf(head.get(from)),
      languageOf(from),
      importable,
    )) {
      if (!found.has(target)) {
        found.set(target, from);
        queue.push(target);
      }
    }
  }
  return [...found].map(([path, from]) => ({ path, from }));
}
