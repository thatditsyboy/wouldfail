// Module boundaries, 02 §5.2. Parses every src/ file with Babel (the same parser we bundle) and
// enforces: the import table, no file-level import cycles, process.exit only in cli/main.ts and
// action/main.ts, child_process only in exec/spawn.ts and git/exec.ts, report/ stays pure (no fs or
// process; TC-REP-048), node builtins use the node: protocol, and bare imports are bundle-allowlisted (some
// only from the modules in PACKAGE_MODULES). src/ may hold TypeScript only. What counts as an
// import, an exit or a process reference is defined in scripts/lib/source-facts.mjs.
//
// Reading of the table: "cli, action, hook may import core/pipeline" is taken to include the
// leaf core files (errors, types, version) that every other module may import as well.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, normalize, relative, sep } from "node:path";
import { BUNDLE_ALLOWLIST } from "./check-deps.mjs";
import { finish, isMain, ROOT } from "./lib/common.mjs";
import { collectFacts } from "./lib/source-facts.mjs";

/** @typedef {import("./lib/source-facts.mjs").ImportRef} ImportRef */

const LANG = ["lang/js", "lang/py"];
const ENGINE = [
  "core",
  "config",
  "git",
  "scope",
  "env",
  "render",
  ...LANG,
  "mutate",
  "sandbox",
  "exec",
  "runners",
  "classify",
  "score",
  "tamper",
  "report",
];
const SURFACE = ["core", "core/pipeline", "report", "render", "config"];

/** Module → modules it may import (besides itself). 02 §5.2. */
export const RULES = Object.freeze({
  core: [],
  "core/pipeline": ENGINE,
  config: ["core"],
  git: ["core"],
  scope: ["core"],
  env: ["core"],
  render: ["core"],
  "lang/js": ["core", "scope", "config"],
  "lang/py": ["core", "scope", "config"],
  mutate: ["core", "scope", "config"],
  sandbox: ["core", "env"],
  exec: ["core", "env"],
  runners: ["core", "exec", "sandbox", ...LANG, "env"],
  classify: ["core", ...LANG, "config"],
  score: ["core", ...LANG, "config"],
  tamper: ["core", ...LANG, "config"],
  report: ["core", "render", "score"],
  cli: SURFACE,
  action: SURFACE,
  hook: SURFACE,
});

const EXIT_ALLOWED = ["cli/main.ts", "action/main.ts"];
const CHILD_PROCESS_ALLOWED = ["exec/spawn.ts", "git/exec.ts"];
const IMPURE_BUILTINS = [
  "fs",
  "fs/promises",
  "child_process",
  "process",
  "os",
  "net",
  "http",
  "https",
  "http2",
  "tls",
  "dgram",
  "dns",
  "cluster",
  "worker_threads",
  "readline",
  "vm",
];
const SOURCE_EXT = /\.(ts|mts|cts)$/;
const FOREIGN_EXT = /\.(js|mjs|cjs|jsx|tsx)$/;

/**
 * Bundled packages a module may import at runtime (type-only imports are free). A package that
 * is not listed here may be imported by any module the table lets import packages at all.
 * picomatch is left open on purpose: 02 plans glob options in sandbox and env as well.
 */
export const PACKAGE_MODULES = Object.freeze({
  "@babel/": ["lang/js", "core/pipeline"],
  "smol-toml": ["config"],
});

/**
 * Module id for a path relative to src/ (posix separators).
 * @param {string} rel
 */
export function moduleOf(rel) {
  // core/execute.ts is the pipeline's execution half (Phase 3 build note PR-3A-1) and
  // core/check.ts the run both surfaces share (PR-3A-13), core/python.ts the Python half and
  // core/hook-scope.ts the hook's git facts for its fast path (Phase 8), and core/backstop.ts
  // the R-WD8 check at the verdict that reads the mutant plan: same rights.
  if (
    rel === "core/pipeline.ts" ||
    rel === "core/execute.ts" ||
    rel === "core/check.ts" ||
    rel === "core/backstop.ts" ||
    rel === "core/python.ts" ||
    rel === "core/hook-scope.ts"
  ) {
    return "core/pipeline";
  }
  const [first, second] = rel.split("/");
  if (first === "lang" && second !== undefined) {
    return `lang/${second}`;
  }
  return first ?? rel;
}

/**
 * TypeScript sources under `dir`, plus any JavaScript-family file, which src/ must not contain
 * (tsconfig has allowJs, so such a file would compile and bundle without being checked here).
 * @param {string} dir
 * @returns {{ sources: string[], foreign: string[] }}
 */
function listSources(dir) {
  /** @type {{ sources: string[], foreign: string[] }} */
  const out = { sources: [], foreign: [] };
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      const inner = listSources(full);
      out.sources.push(...inner.sources);
      out.foreign.push(...inner.foreign);
    } else if (SOURCE_EXT.test(name) && !/\.d\.[mc]?ts$/.test(name)) {
      out.sources.push(full);
    } else if (FOREIGN_EXT.test(name)) {
      out.foreign.push(full);
    }
  }
  return out;
}

/**
 * Checks one import and returns problems (empty if fine).
 * @param {{ rel: string, from: string, ref: ImportRef, files: Set<string> }} input
 * @returns {{ problems: string[], target?: string }}
 */
function checkImport({ rel, from, ref, files }) {
  const where = `src/${rel}:${ref.line}`;
  const spec = ref.source;
  if (spec.startsWith(".")) {
    const target = normalize(join(dirname(rel), spec))
      .split(sep)
      .join("/");
    if (target.startsWith("..")) {
      return { problems: [`${where}: import "${spec}" leaves src/`] };
    }
    if (!files.has(target)) {
      return { problems: [`${where}: import "${spec}" does not resolve to a source file`] };
    }
    const to = moduleOf(target);
    const allowed = /** @type {Record<string, readonly string[]>} */ (RULES)[from];
    if (to !== from && !(allowed ?? []).includes(to)) {
      return { problems: [`${where}: module "${from}" may not import "${to}" (02 §5.2)`], target };
    }
    return { problems: [], target };
  }
  return { problems: checkBareImport(where, rel, from, ref) };
}

/**
 * @param {string} where
 * @param {string} rel
 * @param {string} from
 * @param {ImportRef} ref
 */
function checkBareImport(where, rel, from, ref) {
  const spec = ref.source;
  if (spec.startsWith("node:")) {
    const name = spec.slice("node:".length);
    if (name === "child_process" && !CHILD_PROCESS_ALLOWED.includes(rel)) {
      return [
        `${where}: node:child_process is only allowed in ${CHILD_PROCESS_ALLOWED.join(", ")}`,
      ];
    }
    if (from === "report" && IMPURE_BUILTINS.includes(name)) {
      return [`${where}: report/ must stay pure, it may not import ${spec}`];
    }
    if (from === "core" || from === "core/pipeline" || builtinModules.includes(name)) {
      return [];
    }
    return [`${where}: unknown builtin ${spec}`];
  }
  if (builtinModules.includes(spec.split("/")[0] ?? spec)) {
    return [`${where}: use the node: protocol for "${spec}"`];
  }
  const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  if (from === "core") {
    return [`${where}: core may import node builtins only, found "${spec}"`];
  }
  if (pkg === undefined || !BUNDLE_ALLOWLIST.includes(pkg)) {
    return [`${where}: package "${spec}" is not in the bundle allowlist (02 §5.3)`];
  }
  return ref.typeOnly === true ? [] : checkPackageModule(where, from, pkg);
}

/**
 * @param {string} where
 * @param {string} from
 * @param {string} pkg
 */
function checkPackageModule(where, from, pkg) {
  for (const [prefix, modules] of Object.entries(PACKAGE_MODULES)) {
    const matches = prefix.endsWith("/") ? pkg.startsWith(prefix) : pkg === prefix;
    if (matches && !modules.includes(from)) {
      return [`${where}: only ${modules.join(", ")} may import ${pkg} at runtime`];
    }
  }
  return [];
}

/**
 * File-level import cycles, reported once per cycle.
 * @param {Map<string, string[]>} graph
 */
export function findCycles(graph) {
  /** @type {string[][]} */
  const cycles = [];
  const state = new Map();
  /** @type {string[]} */
  const stack = [];
  /** @param {string} node */
  const dfs = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (state.get(next) === 1) {
        cycles.push([...stack.slice(stack.indexOf(next)), next]);
      } else if (!state.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of [...graph.keys()].sort()) {
    if (!state.has(node)) {
      dfs(node);
    }
  }
  return cycles;
}

/**
 * Runs every boundary rule over a src/ directory.
 * @param {string} srcDir
 * @returns {{ problems: string[], fileCount: number }}
 */
export function checkBoundaries(srcDir) {
  const listed = listSources(srcDir);
  /** @param {string} f */
  const relOf = (f) => relative(srcDir, f).split(sep).join("/");
  const rels = listed.sources.map(relOf);
  const files = new Set(rels);
  /** @type {string[]} */
  const problems = listed.foreign.map(
    (f) => `src/${relOf(f)}: only TypeScript (.ts, .mts, .cts) belongs in src/`,
  );
  /** @type {Map<string, string[]>} */
  const graph = new Map();
  for (const rel of rels) {
    const from = moduleOf(rel);
    const facts = collectFacts(readFileSync(join(srcDir, rel), "utf8"), rel);
    /** @type {string[]} */
    const edges = [];
    for (const ref of facts.imports) {
      const result = checkImport({ rel, from, ref, files });
      problems.push(...result.problems);
      if (result.target !== undefined) {
        edges.push(result.target);
      }
    }
    graph.set(rel, edges);
    for (const { line, message } of facts.violations) {
      problems.push(`src/${rel}:${line}: ${message}`);
    }
    if (!EXIT_ALLOWED.includes(rel)) {
      for (const line of facts.exits) {
        problems.push(
          `src/${rel}:${line}: process.exit is only allowed in ${EXIT_ALLOWED.join(", ")}`,
        );
      }
    }
    if (from === "report") {
      for (const line of new Set(facts.processRefs)) {
        problems.push(`src/${rel}:${line}: report/ must stay pure, it may not use process`);
      }
    }
  }
  for (const cycle of findCycles(graph)) {
    problems.push(`import cycle: ${cycle.map((f) => `src/${f}`).join(" -> ")}`);
  }
  return { problems, fileCount: rels.length };
}

if (isMain(import.meta.url)) {
  const { problems, fileCount } = checkBoundaries(join(ROOT, "src"));
  process.exitCode = finish("check-boundaries", problems, [`checked ${fileCount} source files`]);
}
