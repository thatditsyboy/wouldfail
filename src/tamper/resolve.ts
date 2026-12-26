/**
 * Module and path resolution for the rules: a JS specifier or a Python dotted name to the repo
 * file it names, and a T11 path literal to a repo path. Static: only paths that exist in the
 * given tree count.
 */
import type { ImportFact, PathBase } from "../core/test-facts.ts";

const JS_SUFFIXES = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const INDEXES = ["/index.ts", "/index.tsx", "/index.js", "/index.mjs", "/index.cjs"];

/** `a/b/../c` → `a/c`; null when it climbs out of the repo. */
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

export function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** Joins a repo-relative directory and a relative path. */
export function joinPath(dir: string, rel: string): string | null {
  return normalizePath(dir === "" ? rel : `${dir}/${rel}`);
}

/** The repo file a relative JS specifier names, or null (bare packages, aliases, misses). */
export function resolveJs(
  from: string,
  specifier: string,
  exists: (p: string) => boolean,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = joinPath(dirOf(from), specifier.split("?")[0] ?? specifier);
  if (base === null) {
    return null;
  }
  // `./x.js` may name `x.ts` (TypeScript's ESM convention).
  const stem = base.replace(/\.(?:[cm]?js|jsx)$/, "");
  for (const candidate of [
    ...JS_SUFFIXES.map((s) => base + s),
    ...JS_SUFFIXES.map((s) => stem + s),
    ...INDEXES.map((s) => base + s),
  ]) {
    if (exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function pythonRoots(paths: Iterable<string>): string[] {
  const roots = new Set([""]);
  for (const p of paths) {
    if (p.startsWith("src/")) {
      roots.add("src");
    }
  }
  return [...roots];
}

/** The repo file a Python dotted module names (`pkg.quota` → `pkg/quota.py`), or null. */
export function resolvePyModule(
  from: string,
  dotted: string,
  exists: (p: string) => boolean,
  roots: readonly string[] = pythonRoots([from]),
): string | null {
  const level = /^\.*/.exec(dotted)?.[0].length ?? 0;
  const rest = dotted
    .slice(level)
    .split(".")
    .filter((p) => p !== "");
  let bases: readonly string[] = roots;
  if (level > 0) {
    let dir = dirOf(from);
    for (let i = 1; i < level; i++) {
      dir = dirOf(dir);
    }
    bases = [dir];
  }
  for (const base of bases) {
    const stem = [base, ...rest].filter((p) => p !== "").join("/");
    for (const candidate of [`${stem}.py`, `${stem}/__init__.py`]) {
      if (exists(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/** Every repo module an import statement names (for `from pkg import a`, also `pkg/a.py`). */
export function importTargets(
  from: string,
  fact: ImportFact,
  lang: "js" | "py",
  exists: (p: string) => boolean,
): string[] {
  if (lang === "js") {
    const hit = resolveJs(from, fact.source, exists);
    return hit === null ? [] : [hit];
  }
  const out = new Set<string>();
  const module = resolvePyModule(from, fact.source, exists);
  if (module !== null) {
    out.add(module);
  }
  for (const name of fact.names) {
    if (name.imported !== "*") {
      const sub = resolvePyModule(
        from,
        `${fact.source}${fact.source.endsWith(".") ? "" : "."}${name.imported}`,
        exists,
      );
      if (sub !== null) {
        out.add(sub);
      }
    }
  }
  return [...out];
}

/** A T11 path literal as a repo path: relative to the file's directory, or to the repo root. */
export function resolveReadPath(from: string, path: string, base: PathBase): string | null {
  if (path.startsWith("/")) {
    return null;
  }
  return base === "file" ? joinPath(dirOf(from), path) : normalizePath(path);
}
