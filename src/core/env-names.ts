/**
 * SEC-40 env-name policy shared by config validation (`env.pass`) and, from Phase 3, the child
 * env allowlist. Only names live here; values are never read or logged (SEC-45).
 */

/** Names no flag or config can pass to a child process. `*` is a prefix wildcard. */
export const HARD_DENIED_ENV = Object.freeze([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ACTIONS_*",
  "GITHUB_ENV",
  "GITHUB_OUTPUT",
  "GITHUB_PATH",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_*",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "SSH_AUTH_SOCK",
  "GPG_AGENT_INFO",
]);

function matchesEntry(name: string, entry: string): boolean {
  return entry.endsWith("*") ? name.startsWith(entry.slice(0, -1)) : name === entry;
}

/** True when `name` is hard-denied. Env names are case-sensitive on POSIX; compare upper-case. */
export function isHardDenied(name: string): boolean {
  const upper = name.toUpperCase();
  return HARD_DENIED_ENV.some((entry) => matchesEntry(upper, entry));
}

/** Pattern positions reachable after skipping any run of `*` (each `*` may match nothing). */
function closure(pattern: string, positions: Iterable<number>): Set<number> {
  const out = new Set<number>();
  for (let pos of positions) {
    out.add(pos);
    while (pattern[pos] === "*") {
      pos++;
      out.add(pos);
    }
  }
  return out;
}

/**
 * True when the glob `pattern` (only `*` is special) matches at least one string that starts
 * with `prefix`: simulate the pattern over the prefix; if any state survives, the rest of the
 * pattern can always be completed. Exact (non-prefix) entries are tested directly.
 */
export function globAdmitsPrefix(pattern: string, prefix: string): boolean {
  let states = closure(pattern, [0]);
  for (const char of prefix) {
    const next: number[] = [];
    for (const pos of states) {
      if (pattern[pos] === "*") {
        next.push(pos);
      } else if (pattern[pos] === char) {
        next.push(pos + 1);
      }
    }
    states = closure(pattern, next);
    if (states.size === 0) {
      return false;
    }
  }
  return true;
}

/** True when the glob `pattern` (only `*` is special) matches all of `name`. Case-sensitive. */
export function globMatches(pattern: string, name: string): boolean {
  let states = closure(pattern, [0]);
  for (const char of name) {
    const next: number[] = [];
    for (const pos of states) {
      if (pattern[pos] === "*") {
        next.push(pos);
      } else if (pattern[pos] === char) {
        next.push(pos + 1);
      }
    }
    states = closure(pattern, next);
  }
  return states.has(pattern.length);
}

/**
 * True when an `env.pass` pattern (a name, or a name with `*` wildcards) could admit a
 * hard-denied name: `GITHUB_*` admits `GITHUB_TOKEN`, and `ACTIONS_ID_TOKEN_REQUEST_*` admits
 * names under the denied `ACTIONS_*` prefix (review M4). Compared upper-case.
 */
export function patternAdmitsHardDenied(pattern: string): boolean {
  const upper = pattern.toUpperCase();
  return HARD_DENIED_ENV.some((entry) =>
    entry.endsWith("*") ? globAdmitsPrefix(upper, entry.slice(0, -1)) : globMatches(upper, entry),
  );
}

/** Sorted env var names, for logs. The values are dropped here and never leave this function. */
export function envNames(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env).sort();
}
