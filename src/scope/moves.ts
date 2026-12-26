/**
 * R-WD8 helpers: a change cannot move source out of scope. Text-level and linear on purpose
 * (they run on every changed file before any parser): declared names, relative imports, test
 * blocks and the file names a JS runner collects as tests.
 */
import type { Language } from "../core/types.ts";

const JS_DECLARATIONS: readonly RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
];
const PY_DECLARATIONS: readonly RegExp[] = [
  /^(?:async\s+)?def\s+([A-Za-z_]\w*)/gm,
  /^class\s+([A-Za-z_]\w*)/gm,
];

/**
 * Names a file declares with a body: functions, classes and exported constants (top-level `def`
 * and `class` in Python). A re-export (`export { x } from`) declares nothing: the body moved.
 */
export function declaredNames(text: string, language: Language | null): Set<string> {
  const patterns = language === "py" ? PY_DECLARATIONS : language === null ? [] : JS_DECLARATIONS;
  const names = new Set<string>();
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match[1] !== undefined) {
        names.add(match[1]);
      }
    }
  }
  return names;
}

const JS_TEST_BLOCK = /^\s*(?:it|test|describe)(?:\.[A-Za-z]+)*\s*\(/;
const PY_TEST_BLOCK = /^(\s*)(?:async\s+)?def\s+test_\w*\s*\(|^(\s*)class\s+Test\w*/;

/** True when the file holds at least one test block (`it`, `test`, `describe`; `def test_`). */
export function hasTestBlocks(text: string, language: Language | null): boolean {
  const pattern = language === "py" ? PY_TEST_BLOCK : JS_TEST_BLOCK;
  return text.split("\n").some((line) => pattern.test(line));
}

/**
 * Head line numbers (1-based) inside test blocks, so a moved file that also holds tests has only
 * its other lines mutated. JS: from the block's opening line until its parentheses balance.
 * Python: the `def test_` or `class Test` line and every deeper-indented line after it.
 */
export function testBlockLines(text: string, language: Language | null): Set<number> {
  const lines = text.split("\n");
  const out = new Set<number>();
  if (language === "py") {
    for (let i = 0; i < lines.length; i++) {
      const match = PY_TEST_BLOCK.exec(lines[i] as string);
      if (match === null) {
        continue;
      }
      const indent = (match[1] ?? match[2] ?? "").length;
      out.add(i + 1);
      let j = i + 1;
      for (; j < lines.length; j++) {
        const line = lines[j] as string;
        if (line.trim() !== "" && line.length - line.trimStart().length <= indent) {
          break;
        }
        out.add(j + 1);
      }
      i = j - 1;
    }
    return out;
  }
  for (let i = 0; i < lines.length; i++) {
    if (!JS_TEST_BLOCK.test(lines[i] as string)) {
      continue;
    }
    let depth = 0;
    let j = i;
    for (; j < lines.length; j++) {
      out.add(j + 1);
      for (const ch of lines[j] as string) {
        depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
      }
      if (depth <= 0) {
        break;
      }
    }
    i = j;
  }
  return out;
}

/** A JS/TS file name that vitest and jest collect as a test file by default. */
export function runnerCollectsAsTest(path: string, language: Language | null): boolean {
  return language !== "py" && language !== null && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
}

const JS_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm;
const PY_FROM = /^\s*from\s+([.\w]+)\s+import\b/gm;
const PY_IMPORT = /^\s*import\s+([\w.]+)/gm;
const PY_FROM_NAMES =
  /^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+\(?([\w \t,\n]*?)\)?[ \t]*(?:#.*)?$/gm;

/** `a/./b/../c` → `a/c`; null when it climbs above the root. */
export function normalizePath(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (out.length === 0) {
        return null;
      }
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join("/");
}

const JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * The repo paths among `known` that `from` imports or re-exports: relative JS/TS specifiers (with
 * or without an extension, or a directory's `index`), and Python module paths, relative or
 * dotted from the repo root.
 */
export function importedPaths(
  from: string,
  text: string,
  language: Language | null,
  known: ReadonlySet<string>,
): string[] {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const hits = new Set<string>();
  const tryPath = (candidate: string | null) => {
    if (candidate !== null && known.has(candidate)) {
      hits.add(candidate);
      return true;
    }
    return false;
  };
  if (language === "py") {
    const modules: string[] = [];
    for (const m of text.matchAll(PY_FROM_NAMES)) {
      const mod = m[1] as string;
      modules.push(mod);
      // `from pkg import impl` may import the submodule `pkg/impl.py`.
      for (const name of (m[2] as string).split(",")) {
        const bare = name.trim().split(/\s+/)[0] ?? "";
        if (/^\w+$/.test(bare)) {
          modules.push(mod.endsWith(".") ? `${mod}${bare}` : `${mod}.${bare}`);
        }
      }
    }
    for (const m of text.matchAll(PY_IMPORT)) {
      modules.push(m[1] as string);
    }
    for (const mod of modules) {
      const dots = /^\.+/.exec(mod)?.[0].length ?? 0;
      const rest = mod.slice(dots).split(".").filter(Boolean).join("/");
      const parts = dir === "" ? [] : dir.split("/");
      const base = dots > 0 ? parts.slice(0, parts.length - (dots - 1)).join("/") : "";
      const stem = normalizePath(`${base}/${rest}`);
      if (stem !== null && stem !== "") {
        tryPath(`${stem}.py`) || tryPath(`${stem}/__init__.py`);
      }
    }
    return [...hits];
  }
  if (language === null) {
    return [];
  }
  for (const m of text.matchAll(JS_SPECIFIER)) {
    const spec = m[1] as string;
    if (!spec.startsWith(".")) {
      continue;
    }
    const target = normalizePath(`${dir}/${spec}`);
    if (target === null) {
      continue;
    }
    if (tryPath(target)) {
      continue;
    }
    const stem = target.replace(/\.[cm]?js$/, "");
    if (JS_EXTENSIONS.some((ext) => tryPath(`${stem}${ext}`))) {
      continue;
    }
    JS_EXTENSIONS.some((ext) => tryPath(`${target}/index${ext}`));
  }
  return [...hits];
}

/**
 * Package names a file imports by bare specifier: `clamp`, `@scope/pkg` (from `@scope/pkg/x`),
 * or a Python top-level module (`import clamp.core` and `from clamp import x` give `clamp`).
 * Relative specifiers, `node:` builtins and URLs are not packages.
 */
export function bareImports(text: string, language: Language | null): Set<string> {
  const names = new Set<string>();
  if (language === "py") {
    for (const pattern of [PY_FROM, PY_IMPORT]) {
      for (const m of text.matchAll(pattern)) {
        const top = (m[1] as string).split(".")[0] ?? "";
        if (top !== "") {
          names.add(top);
        }
      }
    }
    return names;
  }
  if (language === null) {
    return names;
  }
  for (const m of text.matchAll(JS_SPECIFIER)) {
    const spec = m[1] as string;
    if (spec.startsWith(".") || spec.startsWith("/") || /^[a-z][\w+.-]*:/i.test(spec)) {
      continue;
    }
    const parts = spec.split("/");
    const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
    if (name !== "" && name !== "@") {
      names.add(name);
    }
  }
  return names;
}

const DEPENDENCY_ROOTS: ReadonlySet<string> = new Set(["node_modules", "site-packages"]);

/**
 * The installed package a committed dependency file belongs to: the segment after the last
 * `node_modules` (two for `@scope/name`) or `site-packages` (a `.py` module loses its
 * extension), with the package's directory. Null when the path holds neither.
 */
export function dependencyPackage(path: string): { name: string; dir: string } | null {
  const parts = path.split("/");
  let at = -1;
  for (let i = parts.length - 2; i >= 0; i--) {
    if (DEPENDENCY_ROOTS.has(parts[i] as string)) {
      at = i;
      break;
    }
  }
  if (at === -1) {
    return null;
  }
  const first = parts[at + 1] as string;
  const scoped = first.startsWith("@") && parts[at] === "node_modules" && at + 2 < parts.length - 1;
  const width = scoped ? 2 : 1;
  const own = parts.slice(at + 1, at + 1 + width).join("/");
  // A single-file Python module sits right under site-packages: `clamp.py` is package `clamp`.
  const isModule = at + width === parts.length - 1;
  const name = isModule ? own.replace(/\.pyi?$/, "") : own;
  if (name === "" || name.startsWith(".")) {
    return null;
  }
  return { name, dir: parts.slice(0, at + 1 + width).join("/") };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * True when a head manifest or lockfile declares `name`: a `package.json` dependency field,
 * `package-lock.json` (`"node_modules/name"`), `yarn.lock` and `pnpm-lock.yaml` (`name@`), or a
 * Python requirement (`pyproject.toml`, `requirements*.txt`, `Pipfile`, `poetry.lock`, `uv.lock`;
 * `-` and `_` alike, any case).
 */
export function manifestDeclares(name: string, files: ReadonlyMap<string, string>): boolean {
  const py = new RegExp(
    `(^|[\\s"'\\[,=])${escapeRe(name).replace(/[-_]/g, "[-_]")}\\s*([=<>~!\\[;"',@]|$)`,
    "im",
  );
  const js = new RegExp(`(^|[\\s"'/])${escapeRe(name)}@`, "m");
  for (const [path, text] of files) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (base === "package.json") {
      try {
        const pkg = JSON.parse(text) as Record<string, unknown>;
        const fields = [
          "dependencies",
          "devDependencies",
          "peerDependencies",
          "optionalDependencies",
        ];
        if (
          fields.some((field) => {
            const deps = pkg[field];
            return typeof deps === "object" && deps !== null && Object.hasOwn(deps, name);
          })
        ) {
          return true;
        }
      } catch {
        // An unparsable manifest declares nothing.
      }
    } else if (base === "package-lock.json" || base === "npm-shrinkwrap.json") {
      if (text.includes(`"node_modules/${name}"`)) {
        return true;
      }
    } else if (base === "yarn.lock" || base === "pnpm-lock.yaml") {
      if (js.test(text)) {
        return true;
      }
    } else if (py.test(text)) {
      return true;
    }
  }
  return false;
}

/** Manifest and lockfile names `manifestDeclares` reads, in each directory from the root down. */
export const MANIFESTS: readonly string[] = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pyproject.toml",
  "requirements.txt",
  "requirements-dev.txt",
  "Pipfile",
  "poetry.lock",
  "uv.lock",
];

const JS_EXPORTED: readonly RegExp[] = [
  /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gm,
];
const JS_EXPORT_LIST = /(?:^\s*export\s*\{|module\.exports\s*=\s*\{)([^}]*)\}/gm;

/**
 * Names a JS/TS file exports: `export function|class|const`, `export { a, b as c }` (the local
 * name), `module.exports = { a }` and `exports.a =`. Python has no export marker: always empty.
 */
export function exportedNames(text: string, language: Language | null): Set<string> {
  const names = new Set<string>();
  if (language === "py" || language === null) {
    return names;
  }
  for (const pattern of JS_EXPORTED) {
    for (const match of text.matchAll(pattern)) {
      names.add(match[1] as string);
    }
  }
  for (const match of text.matchAll(JS_EXPORT_LIST)) {
    for (const part of (match[1] as string).split(",")) {
      const local =
        part
          .trim()
          .split(/\s+as\s+|\s*:\s*/)[0]
          ?.trim() ?? "";
      if (/^[A-Za-z_$][\w$]*$/.test(local)) {
        names.add(local);
      }
    }
  }
  return names;
}

/** Where a lost name came from: the base source path, with its base and head (null: gone) text. */
export interface LostOrigin {
  readonly from: string;
  readonly language: Language | null;
  readonly base: string;
  readonly head: string | null;
}

/**
 * R-WD8 pairing evidence (watchdog M4): a name declared again in `at` pairs it with the base
 * source file that lost it only when the name is exported in both places (JS/TS), or the origin
 * still imports `at`, or names its file (`exec(read_text("rules.txt"))`). A same-named local helper
 * (`price`, `setup`) in an unrelated file is not a move.
 */
export function pairsWith(
  name: string,
  origin: LostOrigin,
  at: { readonly path: string; readonly language: Language | null; readonly text: string },
): boolean {
  if (
    exportedNames(origin.base, origin.language).has(name) &&
    exportedNames(at.text, at.language).has(name)
  ) {
    return true;
  }
  if (origin.head === null) {
    return false;
  }
  if (importedPaths(origin.from, origin.head, origin.language, new Set([at.path])).length > 0) {
    return true;
  }
  return origin.head.includes(at.path.slice(at.path.lastIndexOf("/") + 1));
}
