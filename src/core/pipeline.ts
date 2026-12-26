/**
 * Pipeline front half (02 §2.2): repository → config → range → diff → classify. The later
 * stages (mutation, sandboxes, execution, scoring) attach here in Phases 2 and 3.
 *
 * Order matters for honest errors: usage problems in the working-tree config surface before any
 * history question, and in hook or Action context the policy is read from the resolved base
 * (SEC-61), so the range is resolved first there.
 */

import { relative } from "node:path";
import { type ConfigReader, discoverConfig } from "../config/discover.ts";
import { type ResolvedConfig, resolveConfig } from "../config/policy.ts";
import type { ConfigLayer } from "../config/validate.ts";
import { lsTree, readBlobs, readFileAt } from "../git/blobs.ts";
import { type DemoRepoDeps, prepareDemoRepo as prepareDemoGitRepo } from "../git/demo-repo.ts";
import { collectDiff } from "../git/diff.ts";
import {
  checkGitVersion,
  createGit,
  filterOverrides,
  type Git,
  spawnSyncPort as gitSpawnPort,
} from "../git/exec.ts";
import { listHead, listIgnored, listTree } from "../git/listing.ts";
import { throwIfPartialCloneGap } from "../git/objects.ts";
import {
  inspectRepo,
  type RepoInfo,
  resolveCommit,
  resolvePrRange,
  resolveRange,
  resolveTree,
  validateRef,
} from "../git/range.ts";
import {
  type ChangePlan,
  type Generators,
  type PlanRequest,
  planScopedChange,
} from "../mutate/change.ts";
import {
  chooseRunner,
  type JsRunner,
  packageOf,
  resolveRunner,
  signalsIn,
} from "../runners/detect.ts";
import { attributeFiles, evaluateAttributes } from "../scope/attributes.ts";
import { type ContentSource, classify, sourceOrigin } from "../scope/classify.ts";
import { DEFAULT_TEST_PATTERNS, globMatcher, languageOf } from "../scope/patterns.ts";
import { runTamper } from "../tamper/engine.ts";
import type { ChangedFile, PythonFactsPort, TamperSource } from "../tamper/types.ts";
import { advisoryOf, WouldfailError } from "./errors.ts";
import { localBaseAdvisory } from "./hook-scope.ts";
import type { Logger } from "./log.ts";
import { moveNotice } from "./move-notice.ts";
import type { LanguageGenerator } from "./mutant-types.ts";
import { isSafeRepoPath, joinRepo } from "./paths.ts";
import type { FsPort, ProcPort } from "./ports.ts";
import { scopeDropsSources, scopeSkipsMoves } from "./test-faults.ts";
import {
  type Context,
  type DiffFile,
  type RangeInfo,
  type ScopeResult,
  type TamperResult,
  WORKTREE,
} from "./types.ts";

export type { DemoRepoDeps } from "../git/demo-repo.ts";
export type { ChangePlan, Generators, PlanRequest } from "../mutate/change.ts";

/** The real process port, so the entries (cli/main.ts, action/main.ts) need not import git. */
export const spawnSyncPort: ProcPort = gitSpawnPort;

export interface ScopeRequest {
  readonly cwd: string;
  readonly range: string | null;
  readonly context: Context;
  readonly flags: ConfigLayer;
  readonly configPath: string | null;
  readonly policyFrom: string | null;
  readonly noStrictBaseline: boolean;
  /** Action pull_request event SHAs (M-18). */
  readonly pr?: { readonly baseSha: string; readonly headSha: string };
}

export interface ScopeDeps {
  readonly fs: FsPort;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly proc?: ProcPort;
}

export interface ScopeAnalysis {
  readonly repo: RepoInfo;
  readonly range: RangeInfo;
  readonly config: ResolvedConfig;
  readonly scope: ScopeResult;
  /** Every changed path as git reports it (tamper input: deleted and skipped files too). */
  readonly diff: readonly DiffFile[];
  /** Head-side bytes and the base tree, for mutant generation and the seed. */
  readonly source: ChangeSource;
}

export interface ChangeSource {
  readHead(paths: readonly string[]): ReadonlyMap<string, Buffer>;
  /** Base-ref bytes by path, absent paths omitted (R-WD6 base judgement, tamper rules). */
  readBase(paths: readonly string[]): ReadonlyMap<string, Buffer>;
  /** Every file at head: tracked, plus untracked-not-ignored for a working-tree range. */
  listHead(): readonly string[];
  /** Every file at the base ref. */
  listBase(): readonly string[];
  /** Untracked files ignore rules hide (working-tree ranges only, premortem M18). */
  ignoredUntracked(): readonly string[];
  /** `git rev-parse <base>^{tree}`. */
  baseTree(): string;
  /** The head commit's tree; for a working-tree range, the tree of HEAD (OQ-03). */
  headTree(): string;
}

export function worktreeConfigReader(root: string, fs: FsPort): ConfigReader {
  return {
    label: "",
    read: (name) => fs.readFile(joinRepo(root, name)),
    exists: (name) => fs.lstat(joinRepo(root, name)) !== null,
  };
}

export function refConfigReader(git: Git, commit: string, label: string): ConfigReader {
  return {
    label: `${label}:`,
    read: (name) => readFileAt(git, commit, name),
    exists: (name) => lsTree(git, commit, [name]).has(name),
  };
}

function commitFiles(git: Git, commit: string, paths: readonly string[]): Map<string, Buffer> {
  const entries = lsTree(git, commit, paths.filter(isSafeRepoPath));
  const blobs = readBlobs(
    git,
    [...entries.values()].filter((e) => e.type === "blob" && e.mode !== "120000").map((e) => e.sha),
  );
  const out = new Map<string, Buffer>();
  for (const [path, entry] of entries) {
    const bytes = blobs.get(entry.sha);
    if (bytes !== undefined) {
      out.set(path, bytes);
    }
  }
  return out;
}

function worktreeFiles(root: string, fs: FsPort, paths: readonly string[]): Map<string, Buffer> {
  const realRoot = fs.realpath(root) ?? root;
  const out = new Map<string, Buffer>();
  for (const path of paths.filter(isSafeRepoPath)) {
    const full = joinRepo(root, path);
    const real = fs.realpath(full);
    const bytes = real?.startsWith(`${realRoot}/`) ? fs.readFile(full) : null;
    if (bytes !== null) {
      out.set(path, bytes);
    }
  }
  return out;
}

/**
 * Source roots for R-WD6: of the ancestor directories of `paths`, the ones that hold a
 * mutable-language file anywhere below them at `commit`. The root counts only through files
 * directly in it, or every directory would be a source root.
 */
function baseSourceDirs(git: Git, commit: string, paths: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/").slice(0, -1);
    dirs.add("");
    for (let i = 1; i <= parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  const out = new Set<string>();
  for (const dir of [...dirs].filter((d) => d === "" || isSafeRepoPath(d))) {
    const scope = dir === "" ? [] : ["-r", "--end-of-options", commit, "--", `${dir}/`];
    const args = [
      "--literal-pathspecs",
      "ls-tree",
      "-z",
      "--name-only",
      ...(dir === "" ? ["--end-of-options", commit] : scope),
    ];
    const listing = git.run(args);
    if (listing.status !== 0) {
      throwIfPartialCloneGap(git, args);
    }
    const names = listing.status === 0 ? listing.stdout.toString("utf8").split("\0") : [];
    if (names.some((name) => name.length > 0 && languageOf(name) !== null)) {
      out.add(dir);
    }
  }
  return out;
}

const asText = (files: ReadonlyMap<string, Buffer>) =>
  new Map([...files].map(([path, bytes]) => [path, bytes.toString("utf8")]));

/**
 * Head-side content (the working tree or a commit's blobs) and scope attributes. Attributes that
 * decide scope come from the base ref's `.gitattributes` only (R-WD1); the head's are evaluated
 * only so an attempt to change them can be reported.
 */
export function contentSource(git: Git, root: string, range: RangeInfo, fs: FsPort): ContentSource {
  const read = (paths: readonly string[]) =>
    range.head === WORKTREE ? worktreeFiles(root, fs, paths) : commitFiles(git, range.head, paths);
  return {
    read,
    readBase: (paths) => commitFiles(git, range.base, paths),
    baseSourceDirs: (paths) => baseSourceDirs(git, range.base, paths),
    attributes(paths) {
      const files = attributeFiles(paths);
      return {
        base: evaluateAttributes(asText(commitFiles(git, range.base, files)), paths),
        head: evaluateAttributes(asText(read(files)), paths),
      };
    },
    mentioning: (words, options) =>
      mentioning(
        git,
        range.head === WORKTREE ? null : range.head,
        words,
        options?.ignoreCase === true,
      ),
  };
}

/** TC-SCR-031 fault: every source file leaves `files` as if classification had missed it. */
function dropSources(scope: ScopeResult): ScopeResult {
  const gone = scope.files.filter((f) => f.role === "source");
  return {
    ...scope,
    files: scope.files.filter((f) => f.role !== "source"),
    skipped: [
      ...scope.skipped,
      ...gone.map((f) => ({ path: f.path, reason: "excluded" as const })),
    ],
  };
}

/**
 * Tracked paths at `commit` (null: the working tree) holding any of `words` (R-WD8, PE-56).
 * Fail closed: exit 1 is "no match"; any other failure is `null`, an unknown answer. `-a` reads
 * files git or .gitattributes call binary too, so marking a file binary cannot hide a mention.
 */
function mentioning(
  git: Git,
  commit: string | null,
  words: readonly string[],
  ignoreCase: boolean,
): string[] | null {
  const safe = words.filter((w) => w.length > 0 && !w.includes("\n"));
  if (safe.length === 0) {
    return [];
  }
  const patterns = safe.flatMap((w) => ["-e", w]);
  const at = commit === null ? [] : ["--end-of-options", commit];
  const flags = ["-l", "-z", "-F", "-a", ...(ignoreCase ? ["-i"] : [])];
  const result = git.run(["grep", ...flags, ...patterns, ...at, "--"]);
  if (result.status === 1) {
    return [];
  }
  if (result.status !== 0) {
    return null;
  }
  const prefix = commit === null ? "" : `${commit}:`;
  return result.stdout
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0)
    .map((p) => (p.startsWith(prefix) ? p.slice(prefix.length) : p));
}

function policyBase(
  git: Git,
  request: ScopeRequest,
  range: RangeInfo,
): { sha: string; label: string } | null {
  if (request.policyFrom !== null) {
    let ref: string;
    try {
      ref = validateRef(request.policyFrom, request.policyFrom);
    } catch {
      throw new WouldfailError(
        "WF-E201",
        `--policy-from ${JSON.stringify(request.policyFrom)} is not a valid revision`,
      );
    }
    return { sha: resolveCommit(git, ref), label: ref };
  }
  return request.context === "cli" ? null : { sha: range.base, label: range.base.slice(0, 12) };
}

function openRepo(
  request: Pick<ScopeRequest, "cwd" | "context">,
  deps: ScopeDeps,
): { repo: RepoInfo; git: Git } {
  const gitOptions = {
    context: request.context,
    logger: deps.logger,
    parentEnv: deps.env,
    ...(deps.proc === undefined ? {} : { proc: deps.proc }),
  };
  const probe = createGit({ ...gitOptions, cwd: request.cwd });
  checkGitVersion(probe, deps.logger);
  const repo = inspectRepo(probe, deps.fs);
  // No absolute path in any output (R13, M-21): the root itself is not logged.
  deps.logger.event("repo.root", {
    shallow: repo.shallowCommits.size > 0,
    linkedWorktree: !repo.gitDir.endsWith("/.git"),
  });
  const plain = createGit({ ...gitOptions, cwd: repo.root });
  return {
    repo,
    git: createGit({ ...gitOptions, cwd: repo.root, extraConfig: filterOverrides(plain) }),
  };
}

function classifyScope(
  git: Git,
  repo: RepoInfo,
  range: RangeInfo,
  config: ResolvedConfig,
  deps: ScopeDeps,
): { scope: ScopeResult; diff: DiffFile[] } {
  const diff = collectDiff({ git, fs: deps.fs, root: repo.root, range, logger: deps.logger });
  const options = {
    testPatterns: config.values.get("testPatterns") as readonly string[] | null,
    include: config.values.get("include") as readonly string[],
    exclude: config.values.get("exclude") as readonly string[],
  };
  const content = memoContent(contentSource(git, repo.root, range, deps.fs));
  // R-WD8: the backstop's view of the diff is computed apart from classification.
  const classified = classify(
    diff,
    scopeSkipsMoves(deps.env) ? { ...options, skipMoves: true } : options,
    content,
  );
  const scope = {
    ...(scopeDropsSources(deps.env) ? dropSources(classified) : classified),
    origin: sourceOrigin(diff, options, content),
  };
  // R-WD8: every move of base source gets a notice, even an unchanged rename (WF-W208).
  for (const move of scope.moves ?? []) {
    deps.logger.advisory(advisoryOf(move.code ?? "WF-W208", moveNotice(move)));
  }
  deps.logger.event("scope.classified", {
    source: scope.files.filter((f) => f.role === "source").length,
    test: scope.files.filter((f) => f.role === "test").length,
    config: scope.files.filter((f) => f.role === "config").length,
    skipped: scope.skipped.length,
  });
  return { scope, diff };
}

/**
 * Reads each head and base blob once per run: classification and the R-WD8 backstop ask for the
 * same files, and git or disk reads are the cost.
 */
function memoContent(content: ContentSource): ContentSource {
  const memo = (read: (paths: readonly string[]) => ReadonlyMap<string, Buffer>) => {
    const cache = new Map<string, Buffer | null>();
    return (paths: readonly string[]) => {
      const missing = paths.filter((p) => !cache.has(p));
      if (missing.length > 0) {
        const got = read(missing);
        for (const p of missing) {
          cache.set(p, got.get(p) ?? null);
        }
      }
      const out = new Map<string, Buffer>();
      for (const p of paths) {
        const bytes = cache.get(p);
        if (bytes !== null && bytes !== undefined) {
          out.set(p, bytes);
        }
      }
      return out;
    };
  };
  return {
    read: memo((paths) => content.read(paths)),
    readBase: memo((paths) => content.readBase(paths)),
    baseSourceDirs: (paths) => content.baseSourceDirs(paths),
    attributes: (paths) => content.attributes(paths),
    ...(content.mentioning === undefined
      ? {}
      : {
          mentioning: (words: readonly string[], options?: { readonly ignoreCase?: boolean }) =>
            content.mentioning?.(words, options) ?? null,
        }),
  };
}

function order(request: ScopeRequest): "cli" | "remote-first" {
  return request.context === "hook" ? "remote-first" : "cli";
}

/**
 * R-WD2 / R-WD3: inputs that may not steer the base or the policy in this context are dropped
 * with a WF-W206 notice. In hook mode that is every range, policy flag and config path (the hook
 * command line lives in a working-tree file the agent can edit); in Action mode `--policy-from`
 * is an error and `--no-strict-baseline` is ignored.
 */
function lockDown(request: ScopeRequest, logger: Logger): ScopeRequest {
  const notice = (what: string) =>
    logger.advisory(advisoryOf("WF-W206", `${what} ignored in ${request.context} mode`));
  if (request.context === "action" && request.policyFrom !== null) {
    throw new WouldfailError(
      "WF-E201",
      "--policy-from is only allowed for a local CLI run; the Action reads policy from the base ref",
      "drop `--policy-from`",
    );
  }
  if (request.context === "cli") {
    return request;
  }
  if (request.noStrictBaseline) {
    notice("--no-strict-baseline (the baseline always runs twice here, R10)");
  }
  if (request.context === "action") {
    return { ...request, noStrictBaseline: false };
  }
  const dropped = [
    ...(request.range === null ? [] : [`range ${JSON.stringify(request.range)}`]),
    ...(request.policyFrom === null ? [] : ["--policy-from"]),
    ...(request.configPath === null ? [] : ["--config"]),
    ...[...request.flags.keys()].map((key) => `policy flag for \`${key}\``),
  ];
  for (const what of dropped) {
    notice(what);
  }
  return {
    ...request,
    range: null,
    policyFrom: null,
    configPath: null,
    flags: new Map(),
    noStrictBaseline: false,
  };
}

export function analyzeScope(input: ScopeRequest, deps: ScopeDeps): ScopeAnalysis {
  const { fs, logger } = deps;
  const request = lockDown(input, logger);
  const { repo, git } = openRepo(request, deps);
  const base = {
    context: request.context,
    worktree: worktreeConfigReader(repo.root, fs),
    explicit:
      request.configPath === null
        ? null
        : { path: shownPath(request.cwd, request.configPath), bytes: readExplicit(request, fs) },
    flags: request.flags,
    noStrictBaseline: request.noStrictBaseline,
  };
  // Local CLI: config problems surface before any history question.
  const early =
    request.context === "cli" && request.policyFrom === null
      ? resolveConfig({ ...base, base: null })
      : null;
  const range =
    request.pr === undefined
      ? resolveRange(git, repo, request.range, order(request))
      : resolvePrRange(git, repo, request.pr.baseSha, request.pr.headSha);
  if (
    request.context === "hook" &&
    (range.defaultBranch === "main" || range.defaultBranch === "master")
  ) {
    // R-WD5: no remote-tracking default ref, so the base is a branch the agent can commit to.
    logger.advisory(localBaseAdvisory(range.defaultBranch));
  }
  logger.event("range.resolved", {
    kind: range.kind,
    base: range.base,
    head: range.head,
    defaultBranch: range.defaultBranch,
  });
  const policy = policyBase(git, request, range);
  const config =
    early ??
    resolveConfig({
      ...base,
      base: policy === null ? null : refConfigReader(git, policy.sha, policy.label),
    });
  logger.event("config.loaded", {
    policySource: config.policySource,
    file: config.policyFile,
    policyChanged: config.policyChanged,
  });
  for (const advisory of config.advisories) {
    logger.advisory(advisory);
  }
  const content = contentSource(git, repo.root, range, fs);
  const { scope, diff } = classifyScope(git, repo, range, config, deps);
  return {
    repo,
    range,
    config,
    scope,
    diff,
    source: changeSource(git, range, content),
  };
}

/**
 * The base commit's top-level `mode`, read leniently for the Action (P7-16): when scope fails
 * before the validated config is known, this decides whether the failure meets a gate. No other
 * key is validated, so a typo elsewhere keeps the gate. No config is `observe` (the Action
 * default); `null` when the config cannot be read or `mode` is not a known word.
 */
export function baseConfigMode(
  request: { readonly cwd: string; readonly baseSha: string },
  deps: ScopeDeps,
): "gate" | "observe" | null {
  try {
    const { git } = openRepo({ cwd: request.cwd, context: "action" }, deps);
    const base = resolveCommit(git, request.baseSha);
    const found = discoverConfig(refConfigReader(git, base, base.slice(0, 12)));
    if (found.raw === undefined) {
      return "observe";
    }
    const raw = found.raw;
    const mode =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Readonly<Record<string, unknown>>)["mode"]
        : null;
    return mode === undefined ? "observe" : mode === "gate" || mode === "observe" ? mode : null;
  } catch {
    return null;
  }
}

function changeSource(git: Git, range: RangeInfo, content: ContentSource): ChangeSource {
  return {
    readHead: (paths) => content.read(paths),
    readBase: (paths) => content.readBase(paths),
    listHead: once(() => listHead(git, range)),
    listBase: once(() => listTree(git, range.base)),
    ignoredUntracked: once(() => (range.head === WORKTREE ? listIgnored(git) : [])),
    baseTree: () => resolveTree(git, range.base),
    headTree: () => resolveTree(git, range.head === WORKTREE ? "HEAD" : range.head),
  };
}

function once<T>(fn: () => T): () => T {
  let value: { v: T } | null = null;
  return () => {
    value ??= { v: fn() };
    return value.v;
  };
}

export interface TamperRequest {
  readonly context: Context;
  /** Python facts (the helper); `null` when no Python interpreter is available. */
  readonly python: PythonFactsPort | null;
  /** Scope-time T08 findings raised outside scope (P2-W3 parse, P4-W3 interpreter). */
  readonly extraFindings?: ScopeResult["findings"];
}

/** The tamper engine's view of a scoped change (02 §2.10): every changed path with its role. */
export function tamperChanges(analysis: ScopeAnalysis): ChangedFile[] {
  const roles = new Map(analysis.scope.files.map((f) => [f.path, f.role]));
  const skipped = new Map(analysis.scope.skipped.map((s) => [s.path, s.reason]));
  const testPatterns = analysis.config.values.get("testPatterns") as readonly string[] | null;
  const globs = globMatcher(testPatterns ?? DEFAULT_TEST_PATTERNS);
  const isTest = globs;
  return analysis.diff.map((file) => {
    const role =
      file.status === "deleted"
        ? isTest(file.path)
          ? "test"
          : "deleted"
        : (roles.get(file.path) ?? "skipped");
    return {
      path: file.path,
      oldPath: file.oldPath,
      status: file.status,
      role,
      skipReason: skipped.get(file.path) ?? null,
      untracked: file.untracked,
    };
  });
}

function tamperSource(analysis: ScopeAnalysis): TamperSource {
  const one = (read: (p: readonly string[]) => ReadonlyMap<string, Buffer>) => (path: string) =>
    read([path]).get(path) ?? null;
  return {
    readBase: one(analysis.source.readBase),
    readHead: one(analysis.source.readHead),
    listHead: analysis.source.listHead,
    listBase: analysis.source.listBase,
    ignoredUntracked: analysis.source.ignoredUntracked,
  };
}

/**
 * Tamper findings and verdict for a scoped change (02 §2.10): static only, nothing from the
 * repository runs. Scope's own T08 findings are merged in once (TC-TMP-819).
 */
export function analyzeTamper(analysis: ScopeAnalysis, request: TamperRequest): TamperResult {
  return runTamper({
    changes: tamperChanges(analysis),
    source: tamperSource(analysis),
    policy: analysis.config.values,
    context: request.context,
    scopeFindings: [...analysis.scope.findings, ...(request.extraFindings ?? [])],
    unmeasurable: analysis.scope.unmeasurable,
    python: request.python,
  });
}

/** An absolute `--config` path is shown relative to the cwd: no absolute path in output (m5). */
function shownPath(cwd: string, path: string): string {
  return path.startsWith("/") ? relative(cwd, path) || "." : path;
}

function readExplicit(request: ScopeRequest, fs: FsPort): Buffer | null {
  const path = request.configPath ?? "";
  const full = path.startsWith("/") ? path : joinRepo(request.cwd, path);
  const real = fs.realpath(full);
  return real === null ? null : fs.readFile(real);
}

/**
 * The language front ends the scoped change needs. Babel is imported only when a JS/TS source
 * file is in scope (Q9: `--version` and Python-only runs never load it).
 */
export async function loadGenerators(
  analysis: ScopeAnalysis,
  python: LanguageGenerator | null = null,
): Promise<Generators> {
  const languages = new Set(
    analysis.scope.files.filter((f) => f.role === "source").map((f) => f.language),
  );
  const py = python === null ? {} : { py: python };
  if (!languages.has("js") && !languages.has("ts")) {
    return py;
  }
  const { JS_GENERATOR } = await import("../lang/js/generate.ts");
  return { js: JS_GENERATOR, ts: JS_GENERATOR, ...py };
}

/**
 * Generation for a scoped change (02 §2.3, §2.4): candidates per source file, then suppression,
 * equivalence, dedupe, line-first sampling and identity. Runs no tests and writes nothing.
 * Python joins through `loadGenerators` (its front end is opened by core/python.ts).
 */
export function planChange(
  analysis: ScopeAnalysis,
  generators: Generators,
  request: PlanRequest = {},
): ChangePlan {
  return planScopedChange(
    {
      files: analysis.scope.files,
      values: analysis.config.values,
      readHead: analysis.source.readHead,
      baseTree: analysis.source.baseTree,
      headTree: analysis.source.headTree,
      forced: request.forced ?? [],
    },
    generators,
  );
}

/** The demo's throwaway repository (FR-90): the CLI reaches git only through the pipeline. */
export function prepareDemoRepo(dir: string, deps: DemoRepoDeps): string {
  return prepareDemoGitRepo(dir, deps);
}

/** The git dir of the repository at `cwd` (a linked worktree's own), for `wouldfail report-path`. */
export function repoGitDir(cwd: string, deps: ScopeDeps): string {
  return openRepo({ cwd, context: "cli" }, deps).repo.gitDir;
}

/** The interpreter `doctor` names: how messages show it, its version, pytest's, and the step. */
export interface DoctorPython {
  readonly display: string;
  readonly version: string;
  readonly pytest: string | null;
  readonly source: string;
}

/** One line of `doctor`'s runner section (FR-09, TC-DOC-001..003). */
export type DoctorRunner =
  | {
      readonly kind: "js";
      readonly pkg: string;
      readonly runner: JsRunner;
      readonly version: string;
    }
  | { readonly kind: "cmd" }
  | {
      readonly kind: "pytest";
      /** The interpreter a run would pick, once resolved (`python.ts` `resolvePython`). */
      readonly python: DoctorPython | null;
      /** Why a run could not use Python (WF-E323 refusal, WF-E304/WF-E305), once resolved. */
      readonly error: WouldfailError | null;
      /** Why pytest: the strongest detection signal in words, or "assumed; ..." (TC-SCP-022). */
      readonly signal: string;
    }
  | { readonly kind: "missing"; readonly pkg: string; readonly error: WouldfailError };

/**
 * The runner each changed source file's package would use, found the way a run finds it
 * (`runners/detect.ts`: config files, dependencies, `node_modules`) without starting anything:
 * no test process, no interpreter, no sandbox (TC-DOC-001). A package with no usable runner is
 * `missing` with the WF-E303/WF-E304/WF-E207 error a run would stop on.
 */
export function doctorRunners(analysis: ScopeAnalysis, fs: FsPort): DoctorRunner[] {
  const values = analysis.config.values;
  const sources = analysis.scope.files.filter((f) => f.role === "source");
  if (sources.length === 0) {
    return [];
  }
  if (typeof values.get("cmd") === "string") {
    return [{ kind: "cmd" }];
  }
  const out: DoctorRunner[] = [];
  if (sources.some((f) => f.language === "py")) {
    // Resolved by the caller with the run's own detection (`resolvePython`), which may execute
    // the chosen interpreter's version probe; this function starts nothing.
    out.push({ kind: "pytest", python: null, error: null, signal: "" });
  }
  const root = analysis.repo.root;
  const configured =
    (values.get("runner") as "auto" | "vitest" | "jest" | "pytest" | undefined) ?? "auto";
  const packages = [
    ...new Set(sources.filter((f) => f.language !== "py").map((f) => packageOf(fs, root, f.path))),
  ].sort();
  for (const pkg of packages) {
    const abs = pkg === "" ? root : `${root}/${pkg}`;
    const label = pkg === "" ? "the repository root" : pkg;
    try {
      const runner = chooseRunner(signalsIn(fs, abs), configured, label);
      if (runner === null) {
        throw new WouldfailError(
          "WF-E303",
          `no test runner found for ${label} (looked for vitest and jest)`,
          'set `"runner"` in wouldfail.config.json, or `"cmd"` with the command that runs the tests',
        );
      }
      out.push({ kind: "js", pkg, runner, version: resolveRunner(fs, abs, runner).version });
    } catch (error: unknown) {
      if (!(error instanceof WouldfailError)) {
        throw error;
      }
      out.push({ kind: "missing", pkg, error });
    }
  }
  return out;
}

/** The repository's root and git dir, without range, config or scope work (`doctor --issue`). */
export function repoPaths(cwd: string, deps: ScopeDeps): { root: string; gitDir: string } {
  const { repo } = openRepo({ cwd, context: "cli" }, deps);
  return { root: repo.root, gitDir: repo.gitDir };
}
