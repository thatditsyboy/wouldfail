/**
 * Glob matching for the tamper rules (picomatch, bundled; `dot: true` on POSIX repo paths), the
 * same semantics scope uses for `include`/`exclude`.
 */
import picomatch from "picomatch";

export type Matcher = (path: string) => boolean;

export function globMatcher(globs: readonly string[]): Matcher {
  if (globs.length === 0) {
    return () => false;
  }
  const match = picomatch([...globs], { dot: true });
  return (path) => match(path.replace(/[\n\r\u2028\u2029]/g, "\u2424"));
}

/** Default test-file patterns (FR-04), used where the scope's own list is not at hand. */
export const DEFAULT_TEST_GLOBS: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/test_*.py",
  "**/*_test.py",
  "**/tests/**/*.py",
  "**/conftest.py",
];
