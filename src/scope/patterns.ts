/**
 * Path patterns for classification (01 FR-04, FR-05; 02 §2.2.3, §2.10; SEC-62).
 * Globs use picomatch (bundled) with `dot: true` against POSIX repo-relative paths.
 */
import picomatch from "picomatch";
import type { Language } from "../core/types.ts";

/**
 * The default patterns a runner collects by file name. A Python file under `tests/` that none
 * of these match is a helper candidate (PE-56, PE-57): it is measured as source unless tests
 * mention it and nothing else in the repository does (`scope/classify.ts`).
 */
export const COLLECTED_TEST_PATTERNS: readonly string[] = Object.freeze([
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/test_*.py",
  "**/*_test.py",
  "**/conftest.py",
]);

/** FR-04 defaults. `testPatterns` in config replaces them all. */
export const DEFAULT_TEST_PATTERNS: readonly string[] = Object.freeze([
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/test_*.py",
  "**/*_test.py",
  "**/tests/**/*.py",
  "**/conftest.py",
]);

/** Policy and config files: tamper input (T08) and the SEC-62 banner; never mutated (§2.10). */
export const POLICY_PATTERNS: readonly string[] = Object.freeze([
  "wouldfail.config.json",
  "**/pyproject.toml",
  "**/setup.cfg",
  "**/tox.ini",
  "**/.coveragerc",
  "**/pytest.ini",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/jest.config.*",
  "**/package.json",
  "**/.nycrc*",
  "**/.c8rc*",
  ".github/workflows/**",
  ".github/actions/**",
  ".claude/**",
  ".codex/**",
  ".opencode/**",
  "AGENTS.md",
  // R-WD1: attribute files can change scope, so a change to one is a tamper input (T08).
  "**/.gitattributes",
]);

export const DEPENDENCY_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "venv",
  "site-packages",
  ".git",
]);
export const BUILD_DIRS: ReadonlySet<string> = new Set(["dist", "build"]);

const EXTENSIONS: Readonly<Record<string, Language>> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "js",
  ".jsx": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".py": "py",
};

/** Language by extension, or `null` when the extension is not mutable (FR-06). */
export function languageOf(path: string): Language | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? null : (EXTENSIONS[base.slice(dot)] ?? null);
}

export type Matcher = (path: string) => boolean;

/** One matcher for a list of globs; an empty list matches nothing. */
export function globMatcher(globs: readonly string[]): Matcher {
  if (globs.length === 0) {
    return () => false;
  }
  const match = picomatch([...globs], { dot: true });
  // picomatch compiles to a regex whose `.` stops at line breaks; a name may contain one.
  return (path) => match(path.replace(/[\n\r\u2028\u2029]/g, "\u2424"));
}

export function segments(path: string): string[] {
  return path.split("/");
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
