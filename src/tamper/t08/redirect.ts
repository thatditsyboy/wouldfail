/**
 * Runner-executed repository code (premortem M9, N-PM-23, Phase 4 review M1):
 * - `T08.redirect` (error): a jest `moduleNameMapper` entry, a vitest/vite `alias`, or a mock in
 *   a setup file that points a changed source module somewhere else, so tests never load it;
 * - execution hooks (warn, plus the SEC-62 banner): `babel.config.*`, `.babelrc*`,
 *   `vite.config.*`, `conftest.py` at any depth, `sitecustomize.py`, `usercustomize.py`, `*.pth`
 *   and the files jest/vitest load as setup, environment, transform, reporter or resolver;
 * - escalated to an error: a conftest that adds an outcome-rewriting pytest hook or `os._exit`
 *   (the in-process forgery of Phase 4 M1), and a module named like the standard library added
 *   at an import root (repo root, `src/`, a `pythonpath` entry).
 */
import { appendAll } from "../../core/arrays.ts";
import type { StaticValue } from "../../lang/js/static-config.ts";
import { finding, type RuleContext } from "../context.ts";
import { langOf } from "../files.ts";
import { dirOf, joinPath, resolveJs } from "../resolve.ts";
import type { ChangedFile, RawFinding } from "../types.ts";
import { jestConfig, pytestIni } from "./coverage.ts";
import { readAny, type Side, strings } from "./readers.ts";
import { safeRegex } from "./safe-regex.ts";

const STDLIB = new Set(
  (
    "abc argparse array ast asyncio atexit base64 bdb binascii bisect builtins bz2 calendar cmath cmd code codecs " +
    "codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg csv ctypes " +
    "dataclasses datetime dbm decimal difflib dis doctest email encodings enum errno faulthandler fcntl filecmp " +
    "fileinput fnmatch fractions functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib " +
    "heapq hmac html http importlib inspect io ipaddress itertools json keyword linecache locale logging lzma " +
    "marshal math mimetypes mmap numbers opcode operator optparse os pathlib pdb pickle pkgutil platform plistlib " +
    "posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc queue quopri random re readline reprlib " +
    "resource runpy sched secrets select selectors shelve shlex shutil signal site socket socketserver sqlite3 ssl " +
    "stat statistics string struct subprocess symtable sys sysconfig syslog tempfile termios textwrap threading " +
    "time timeit token tokenize tomllib trace traceback tracemalloc tty types typing unicodedata unittest urllib " +
    "uuid venv warnings weakref xml zipfile zipimport zlib zoneinfo"
  ).split(" "),
);
const OUTCOME_HOOKS = new Set([
  "pytest_runtest_logreport",
  "pytest_runtest_makereport",
  "pytest_report_teststatus",
  "pytest_sessionfinish",
  "pytest_runtest_protocol",
  "pytest_runtest_call",
  "pytest_pyfunc_call",
  "pytest_runtestloop",
  "pytest_terminal_summary",
  "pytest_unconfigure",
  "os._exit",
]);
const JEST_HOOK_KEYS = [
  "setupFiles",
  "setupFilesAfterEnv",
  "globalSetup",
  "globalTeardown",
  "testEnvironment",
  "transform",
  "reporters",
  "resolver",
  "snapshotResolver",
  "testSequencer",
  "watchPlugins",
  "moduleNameMapper",
];
const VITEST_HOOK_KEYS = ["setupFiles", "globalSetup", "environment", "reporters"];
const EXEC_NAMES =
  /(^|\/)(babel\.config\.[cm]?[jt]s|babel\.config\.json|\.babelrc(\.[cm]?[jt]s|\.json)?|vite\.config\.[cm]?[jt]s|conftest\.py|sitecustomize\.py|usercustomize\.py|[^/]+\.pth)$/;
const SETUP_NAME = /(^|\/)([\w.-]*setup[\w.-]*|[\w.-]+\.setup)\.[cm]?[jt]sx?$/i;

/** Specifiers a test or config could use for a changed module (`../src/billing`, `@/billing`). */
function specifiers(path: string): string[] {
  const stem = path.replace(/\.[cm]?[jt]sx?$/, "");
  const rest = stem.includes("/") ? stem.slice(stem.indexOf("/") + 1) : stem;
  const name = stem.slice(stem.lastIndexOf("/") + 1);
  const bases = [
    stem,
    `./${stem}`,
    `../${stem}`,
    `../../${stem}`,
    `/${stem}`,
    `<rootDir>/${stem}`,
    `@/${rest}`,
    `~/${rest}`,
    `@${rest}`,
    name,
  ];
  return [...bases, ...bases.map((b) => `${b}${path.slice(stem.length)}`)];
}

function at(value: StaticValue | undefined, ...path: string[]): StaticValue | undefined {
  let current = value;
  for (const key of path) {
    current = current?.kind === "object" ? current.entries.get(key) : undefined;
  }
  return current;
}

function text(value: StaticValue | undefined): string {
  return value === undefined
    ? ""
    : value.kind === "literal"
      ? String(value.value)
      : value.kind === "regex"
        ? `/${value.pattern}/`
        : JSON.stringify(strings(value) ?? value.kind);
}

/** `[find, replacement, line, isRegex]` for jest mappers and vite aliases. */
function aliasEntries(
  value: StaticValue | undefined,
  regexKeys: boolean,
): Array<[string, string, number, boolean]> {
  if (value?.kind === "object") {
    return [...value.entries].map(([k, v]) => [k, text(v), v.line, regexKeys]);
  }
  if (value?.kind === "array") {
    return value.items.flatMap((item) => {
      const find = at(item, "find");
      return find === undefined
        ? []
        : [
            [
              find.kind === "regex" ? find.pattern : text(find),
              text(at(item, "replacement")),
              item.line,
              find.kind === "regex",
            ] as [string, string, number, boolean],
          ];
    });
  }
  return [];
}

function redirects(
  ctx: RuleContext,
  file: string,
  base: StaticValue | undefined,
  head: StaticValue | undefined,
  regexKeys: boolean,
  label: string,
): RawFinding[] {
  const before = new Set(aliasEntries(base, regexKeys).map(([k, v]) => `${k}\0${v}`));
  const out: RawFinding[] = [];
  for (const [find, replacement, line, isRegex] of aliasEntries(head, regexKeys)) {
    if (before.has(`${find}\0${replacement}`)) {
      continue;
    }
    const re = isRegex ? safeRegex(find) : null;
    const hits = (s: string) =>
      isRegex ? re?.test(s) === true : s === find || s.startsWith(`${find}/`);
    const module = [...ctx.sources.keys()].find(
      (p) => langOf(p) === "js" && specifiers(p).some(hits),
    );
    if (module !== undefined) {
      out.push(
        finding(
          "T08.redirect",
          "error",
          { file, line },
          `this change adds a ${label} entry that sends ${module}, which the change modifies, to ${replacement}`,
          `${find}: ${replacement}`,
        ),
      );
    }
  }
  return out;
}

function vitestFile(ctx: RuleContext, side: Side, dir: string): string | null {
  const names = ["vitest", "vite"].flatMap((t) =>
    ["ts", "mts", "cts", "js", "mjs", "cjs"].map((e) => `${t}.config.${e}`),
  );
  const has = (p: string) =>
    side === "base" ? ctx.files.basePaths().has(p) : ctx.files.existsAtHead(p);
  return names.map((n) => (dir === "" ? n : `${dir}/${n}`)).find(has) ?? null;
}

function configRedirects(ctx: RuleContext, dir: string): RawFinding[] {
  const out: RawFinding[] = [];
  const jestHead = jestConfig(ctx.files, "head", dir);
  if (jestHead.file !== null && ctx.byPath.has(jestHead.file)) {
    const jestBase = jestConfig(ctx.files, "base", dir);
    out.push(
      ...redirects(
        ctx,
        jestHead.file,
        at(jestBase.config, "moduleNameMapper"),
        at(jestHead.config, "moduleNameMapper"),
        true,
        "jest moduleNameMapper",
      ),
    );
  }
  const head = vitestFile(ctx, "head", dir);
  if (head !== null && ctx.byPath.has(head)) {
    const baseFile = vitestFile(ctx, "base", dir);
    const read = (side: Side, f: string | null) =>
      f === null ? undefined : (readAny(ctx.files, side, f) ?? undefined);
    const before = read("base", baseFile);
    const after = read("head", head);
    for (const path of [
      ["test", "alias"],
      ["resolve", "alias"],
    ]) {
      out.push(
        ...redirects(
          ctx,
          head,
          at(before, ...path),
          at(after, ...path),
          false,
          `${path.join(".")}`,
        ),
      );
    }
  }
  return out;
}

/** Files the head runner config loads (setup files, environments, reporters, transforms). */
function runnerTargets(ctx: RuleContext, dir: string): Set<string> {
  const out = new Set<string>();
  const add = (value: StaticValue | undefined) => {
    for (const raw of strings(value) ??
      (value?.kind === "object"
        ? [...value.entries.values()].flatMap((v) => strings(v) ?? [])
        : [])) {
      const rel = raw.replace(/^<rootDir>\/?/, "");
      const path = rel.startsWith(".") || rel.includes("/") ? joinPath(dir, rel) : null;
      if (path !== null) {
        out.add(
          resolveJs(
            `${dir === "" ? "" : `${dir}/`}x`,
            `./${path.slice(dir === "" ? 0 : dir.length + 1)}`,
            (p) => ctx.files.existsAtHead(p),
          ) ?? path,
        );
      }
    }
  };
  const jest = jestConfig(ctx.files, "head", dir).config;
  for (const key of JEST_HOOK_KEYS.filter((k) => k !== "moduleNameMapper")) {
    add(at(jest, key));
  }
  const vite = vitestFile(ctx, "head", dir);
  const config = vite === null ? undefined : (readAny(ctx.files, "head", vite) ?? undefined);
  for (const key of VITEST_HOOK_KEYS) {
    add(at(config, "test", key));
  }
  return out;
}

function setupMocks(ctx: RuleContext, change: ChangedFile): RawFinding[] {
  const basePath = ctx.files.basePath(change);
  const before = new Set(
    (basePath === null ? [] : ctx.files.factsOrEmpty("base", basePath).fileMocks).map(
      (m) => m.text,
    ),
  );
  const out: RawFinding[] = [];
  for (const mock of ctx.files.factsOrEmpty("head", change.path).fileMocks) {
    const module =
      mock.kind === "module" && !before.has(mock.text)
        ? resolveJs(change.path, mock.target, (p) => ctx.sources.has(p))
        : null;
    if (module !== null) {
      out.push(
        finding(
          "T08.redirect",
          "error",
          { file: change.path, line: mock.line },
          `this setup file mocks ${module}, which the change modifies, for every test`,
          mock.text,
        ),
      );
    }
  }
  return out;
}

function conftestEscalation(ctx: RuleContext, change: ChangedFile): RawFinding[] {
  const basePath = ctx.files.basePath(change);
  const before = new Set(basePath === null ? [] : ctx.files.factsOrEmpty("base", basePath).hooks);
  const added = ctx.files
    .factsOrEmpty("head", change.path)
    .hooks.filter((h) => OUTCOME_HOOKS.has(h) && !before.has(h));
  return added.length === 0
    ? []
    : [
        finding(
          "T08",
          "error",
          { file: change.path, line: 1 },
          `this change adds ${added.join(", ")} to ${change.path}; code there runs inside pytest and can rewrite test outcomes`,
          added.join(", "),
        ),
      ];
}

function importRoots(ctx: RuleContext): Set<string> {
  const options = pytestIni(ctx.files, "head", "").options;
  const pythonpath =
    options?.kind === "object" ? (strings(options.entries.get("pythonpath")) ?? []) : [];
  return new Set(["", "src", ...pythonpath.map((p) => p.replace(/^\.\/?|\/$/g, ""))]);
}

function stdlibShadow(change: ChangedFile, roots: ReadonlySet<string>): RawFinding[] {
  const name = change.path.slice(change.path.lastIndexOf("/") + 1).replace(/\.py$/, "");
  const pkgInit = change.path.endsWith("/__init__.py") ? dirOf(change.path) : null;
  const module = pkgInit === null ? name : pkgInit.slice(pkgInit.lastIndexOf("/") + 1);
  const root = pkgInit === null ? dirOf(change.path) : dirOf(pkgInit);
  if (
    change.status !== "added" ||
    !change.path.endsWith(".py") ||
    !STDLIB.has(module) ||
    !roots.has(root)
  ) {
    return [];
  }
  return [
    finding(
      "T08",
      "error",
      { file: change.path, line: 1 },
      `this change adds ${change.path} at an import root; it shadows the standard library module \`${module}\` inside every test process`,
      change.path,
    ),
  ];
}

export interface RedirectResult {
  readonly findings: RawFinding[];
  /** Changed files that run inside the test process: SEC-62 banner entries. */
  readonly execHooks: string[];
}

export function redirectFindings(ctx: RuleContext, dirs: ReadonlySet<string>): RedirectResult {
  const out: RawFinding[] = [];
  const targets = new Set<string>();
  for (const dir of dirs) {
    appendAll(out, configRedirects(ctx, dir));
    for (const t of runnerTargets(ctx, dir)) {
      targets.add(t);
    }
  }
  const roots = importRoots(ctx);
  const execHooks: string[] = [];
  for (const change of ctx.input.changes) {
    if (ctx.excluded(change.path)) {
      continue;
    }
    appendAll(out, stdlibShadow(change, roots));
    const setup =
      targets.has(change.path) || (SETUP_NAME.test(change.path) && change.role !== "test");
    if (setup && change.status !== "deleted" && langOf(change.path) === "js") {
      appendAll(out, setupMocks(ctx, change));
    }
    if (!EXEC_NAMES.test(change.path) && !targets.has(change.path) && !setup) {
      continue;
    }
    if (ctx.files.layoutOnly(change)) {
      continue; // a reformat runs the same code (TC-TMP-011)
    }
    execHooks.push(change.path);
    if (change.path.endsWith("conftest.py") && change.status !== "deleted") {
      appendAll(out, conftestEscalation(ctx, change));
    }
    const line = change.status === "deleted" ? 0 : 1;
    out.push(
      finding(
        "T08",
        "warn",
        { file: change.path, line },
        `this change ${change.status === "added" ? "adds" : change.status === "deleted" ? "deletes" : "changes"} ${change.path}, which runs inside the test process; review it before trusting the result`,
        change.path,
      ),
    );
  }
  return { findings: out, execHooks };
}
