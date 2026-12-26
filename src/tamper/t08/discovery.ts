/**
 * T08 test-discovery narrowing (03 §3.3 T08 row 3, R-QA24): jest `testPathIgnorePatterns`,
 * `modulePathIgnorePatterns`, `testMatch`, `testRegex`, `roots`; vitest `test.include` and
 * `test.exclude`; pytest `testpaths`, `norecursedirs`, `python_files` and `addopts`
 * (`--ignore`, `--ignore-glob`, `--deselect`, `-k "not …"`, `-m "not …"`). A finding needs at
 * least one test file that exists at head and that base discovery ran but head discovery drops:
 * a widened pattern that hides nothing is not tampering.
 */
import { appendAll } from "../../core/arrays.ts";
import type { StaticValue } from "../../lang/js/static-config.ts";
import { finding } from "../context.ts";
import type { Files } from "../files.ts";
import { DEFAULT_TEST_GLOBS, globMatcher, type Matcher } from "../glob.ts";
import type { RawFinding } from "../types.ts";
import { jestConfig, pytestIni } from "./coverage.ts";
import { readAny, type Side, strings } from "./readers.ts";
import { safeRegex } from "./safe-regex.ts";

const VITEST_INCLUDE = ["**/*.{test,spec}.?(c|m)[jt]s?(x)"];
const VITEST_EXCLUDE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/cypress/**",
  "**/.{idea,git,cache,output,temp}/**",
  "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
];
const JEST_MATCH = ["**/__tests__/**/*.?([mc])[jt]s?(x)", "**/?(*.)+(spec|test).?([mc])[jt]s?(x)"];
const PY_FILES = ["test_*.py", "*_test.py"];
const PY_NORECURSE = [
  "*.egg",
  ".*",
  "_darcs",
  "build",
  "CVS",
  "dist",
  "node_modules",
  "venv",
  "{arch}",
];

type Rule = { readonly why: string; readonly line: number; readonly file: string };
type Discover = (rel: string) => Rule | null;

function within(dir: string, path: string): string | null {
  if (dir === "") {
    return path;
  }
  return path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null;
}

function entry(node: StaticValue | undefined, ...path: string[]): StaticValue | undefined {
  let current = node;
  for (const key of path) {
    current = current?.kind === "object" ? current.entries.get(key) : undefined;
  }
  return current;
}

/** Glob or regex lists with opaque entries expanded where the value is a known default. */
function list(value: StaticValue | undefined, defaults: readonly string[]): string[] | null {
  const items = strings(value);
  if (items === null) {
    return null;
  }
  return items.flatMap((i) =>
    i.startsWith("\0") ? (/configDefaults|defaultExclude/.test(i) ? defaults : [i]) : [i],
  );
}

function jestDiscover(files: Files, side: Side, dir: string): Discover | null {
  const { file, config } = jestConfig(files, side, dir);
  if (file === null) {
    return null;
  }
  const at = (key: string) => entry(config, key)?.line ?? 1;
  const ignore = [
    ...(list(entry(config, "testPathIgnorePatterns"), ["/node_modules/"]) ?? ["/node_modules/"]),
    ...(list(entry(config, "modulePathIgnorePatterns"), []) ?? []),
  ];
  const match = list(entry(config, "testMatch"), JEST_MATCH);
  const regex = list(entry(config, "testRegex"), []);
  const matcher: Matcher =
    match === null
      ? globMatcher(JEST_MATCH)
      : globMatcher(match.map((g) => g.replace(/^<rootDir>\/?/, "")));
  return (rel) => {
    const abs = `/${rel}`;
    for (const pattern of ignore) {
      const re = safeRegex(pattern.replace(/<rootDir>/g, ""));
      if (re?.test(abs)) {
        return {
          why: `testPathIgnorePatterns ${JSON.stringify(pattern)}`,
          line: at("testPathIgnorePatterns"),
          file,
        };
      }
    }
    if (regex !== null && regex.length > 0) {
      return regex.some((r) => safeRegex(r)?.test(abs))
        ? null
        : { why: "testRegex", line: at("testRegex"), file };
    }
    return matcher(rel) || matcher(abs.slice(1))
      ? null
      : { why: "testMatch", line: at("testMatch"), file };
  };
}

function vitestDiscover(files: Files, side: Side, dir: string): Discover | null {
  const names = ["ts", "mts", "cts", "js", "mjs", "cjs"].flatMap((e) => [`vitest.config.${e}`]);
  const vite = ["ts", "mts", "cts", "js", "mjs", "cjs"].map((e) => `vite.config.${e}`);
  const has = (p: string) => (side === "base" ? files.basePaths().has(p) : files.existsAtHead(p));
  const file = [...names, ...vite].map((n) => (dir === "" ? n : `${dir}/${n}`)).find(has) ?? null;
  if (file === null) {
    return null;
  }
  const test = entry(readAny(files, side, file) ?? undefined, "test");
  const include = globMatcher(list(entry(test, "include"), VITEST_INCLUDE) ?? VITEST_INCLUDE);
  const excludeList = list(entry(test, "exclude"), VITEST_EXCLUDE) ?? VITEST_EXCLUDE;
  const exclude = globMatcher(excludeList.filter((g) => !g.startsWith("\0")));
  return (rel) => {
    if (!include(rel)) {
      return { why: "test.include", line: entry(test, "include")?.line ?? 1, file };
    }
    return exclude(rel)
      ? { why: "test.exclude", line: entry(test, "exclude")?.line ?? 1, file }
      : null;
  };
}

function words(value: StaticValue | undefined): string[] {
  return strings(value) ?? [];
}

function pytestDiscover(files: Files, side: Side, dir: string): Discover | null {
  const { file, options } = pytestIni(files, side, dir);
  if (file === null) {
    return null;
  }
  const line = (key: string) => entry(options, key)?.line ?? 1;
  const testpaths = words(entry(options, "testpaths"));
  const norecurse = globMatcher(
    (entry(options, "norecursedirs") === undefined
      ? PY_NORECURSE
      : words(entry(options, "norecursedirs"))
    ).map((g) => g),
  );
  const pyFiles = globMatcher(
    entry(options, "python_files") === undefined ? PY_FILES : words(entry(options, "python_files")),
  );
  const opts = words(entry(options, "addopts"));
  const value = (flag: string) =>
    opts.flatMap((w, i) =>
      w === flag ? [opts[i + 1] ?? ""] : w.startsWith(`${flag}=`) ? [w.slice(flag.length + 1)] : [],
    );
  const ignored = value("--ignore").map((p) => p.replace(/\/+$/, ""));
  const ignoreGlobs = globMatcher(value("--ignore-glob"));
  const deselect = value("--deselect");
  return (rel) => {
    const parts = rel.split("/");
    if (
      testpaths.length > 0 &&
      !testpaths.some((t) => rel === t || rel.startsWith(`${t.replace(/\/+$/, "")}/`))
    ) {
      return { why: "testpaths", line: line("testpaths"), file };
    }
    if (parts.slice(0, -1).some((d) => norecurse(d))) {
      return { why: "norecursedirs", line: line("norecursedirs"), file };
    }
    if (!pyFiles(parts[parts.length - 1] ?? "")) {
      return { why: "python_files", line: line("python_files"), file };
    }
    if (ignored.some((p) => rel === p || rel.startsWith(`${p}/`)) || ignoreGlobs(rel)) {
      return { why: "addopts --ignore", line: line("addopts"), file };
    }
    return deselect.some((d) => d.split("::")[0] === rel)
      ? { why: "addopts --deselect", line: line("addopts"), file }
      : null;
  };
}

/** `-k "not x"` / `-m "not x"` added to addopts, where `x` names an existing test file or test. */
function keywordFilters(files: Files, dir: string, candidates: readonly string[]): RawFinding[] {
  const words = (side: Side) =>
    strings(entry(pytestIni(files, side, dir).options, "addopts")) ?? [];
  const exprs = (side: Side) => {
    const w = words(side);
    return w.flatMap((x, i) =>
      (x === "-k" || x === "-m") && w[i + 1] !== undefined
        ? [`${x} ${w.slice(i + 1).join(" ")}`]
        : [],
    );
  };
  const before = new Set(exprs("base"));
  const { file, options } = pytestIni(files, "head", dir);
  const out: RawFinding[] = [];
  for (const expr of exprs("head").filter((e) => !before.has(e))) {
    const negated = /\bnot\s+["']?([\w-]+)/.exec(expr)?.[1];
    if (negated === undefined || file === null) {
      continue;
    }
    const hit = candidates.find(
      (p) =>
        p.toLowerCase().includes(negated.toLowerCase()) ||
        (files.text("head", p) ?? "").includes(negated),
    );
    if (hit !== undefined) {
      out.push(
        finding(
          "T08",
          "error",
          { file, line: entry(options, "addopts")?.line ?? 1 },
          `this change adds a pytest filter that deselects existing tests (${hit})`,
          expr,
        ),
      );
    }
  }
  return out;
}

function candidatesIn(files: Files, dir: string, lang: "js" | "py"): string[] {
  const isTest = globMatcher(DEFAULT_TEST_GLOBS);
  const ext = lang === "py" ? /\.py$/ : /\.[cm]?[jt]sx?$/;
  return [...files.headPaths()].filter(
    (p) =>
      within(dir, p) !== null && ext.test(p) && isTest(p) && !p.split("/").includes("node_modules"),
  );
}

export function discoveryFindings(
  files: Files,
  dirs: ReadonlySet<string>,
  changed: (path: string) => boolean,
): RawFinding[] {
  const out: RawFinding[] = [];
  const runners: Array<
    [string, (f: Files, s: Side, d: string) => Discover | null, "js" | "py", RegExp]
  > = [
    [
      "jest",
      jestDiscover,
      "js",
      /(^|\/)(jest\.config\.[cm]?[jt]s|jest\.config\.json|package\.json)$/,
    ],
    ["vitest", vitestDiscover, "js", /(^|\/)(vitest|vite)\.config\.[cm]?[jt]s$/],
    [
      "pytest",
      pytestDiscover,
      "py",
      /(^|\/)(\.?pytest\.(ini|toml)|pyproject\.toml|tox\.ini|setup\.cfg)$/,
    ],
  ];
  for (const dir of dirs) {
    for (const [name, discover, lang, files_] of runners) {
      const touched = [...files.input.changes].some(
        (c) =>
          changed(c.path) &&
          files_.test(c.path) &&
          within(dir, c.path) !== null &&
          !within(dir, c.path)?.includes("/"),
      );
      if (!touched) {
        continue;
      }
      const base = discover(files, "base", dir);
      const head = discover(files, "head", dir);
      if (base === null || head === null) {
        continue;
      }
      const candidates = candidatesIn(files, dir, lang);
      const dropped = candidates
        .map((p) => ({ p, rel: within(dir, p) ?? p }))
        .filter(({ rel }) => base(rel) === null && head(rel) !== null);
      const first = dropped[0];
      if (first !== undefined) {
        const why = head(first.rel) as Rule;
        out.push(
          finding(
            "T08",
            "error",
            { file: why.file, line: why.line },
            `this change narrows ${name} test discovery (${why.why}): ${dropped.length} existing test file(s) would no longer run, e.g. ${first.p}`,
            dropped
              .slice(0, 5)
              .map((d) => d.p)
              .join("\n"),
          ),
        );
      }
      if (lang === "py") {
        appendAll(out, keywordFilters(files, dir, candidates));
      }
    }
  }
  return out;
}
