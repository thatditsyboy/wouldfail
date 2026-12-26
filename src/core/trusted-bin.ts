/**
 * Trusted system binaries in Action mode (R-PM3, premortem B3).
 *
 * In the Action, code from the PR can run before wouldfail starts (an install step's lifecycle
 * scripts) and can prepend a directory holding a fake `git` to `$GITHUB_PATH`. So in Action
 * context `git` and `ps` are never looked up on `PATH`: they come from a fixed list of system
 * directories, and a candidate whose real path lies under `$GITHUB_WORKSPACE`, `$RUNNER_TEMP` or
 * `$HOME` is refused. The precheck step (before any install) is what stops an install script from
 * replacing a system binary itself; this closes the `PATH` route.
 */

/** Searched in order. `/usr/bin` first: GitHub's Ubuntu and macOS images keep git there. */
export const TRUSTED_BIN_DIRS: readonly string[] = Object.freeze([
  "/usr/bin",
  "/bin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
]);

export type TrustedTool = "git" | "ps" | "python3";

export interface BinaryProbe {
  /** Real path of `path` when it is an executable regular file (after symlinks), else null. */
  realExecutable(path: string): string | null;
  /** Real path of a directory, or null; used to resolve the untrusted roots (PS-22). */
  realDir?(path: string): string | null;
}

/** An absolute directory from the env without trailing slashes; null when empty or `/`. */
function rootOf(value: string | undefined): string | null {
  if (value?.startsWith("/") !== true) {
    return null;
  }
  const trimmed = value.replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The roots as given and as resolved (PS-22): candidates are compared by real path, so a root
 * reached through a symlink (macOS `/var`, a linked HOME) must be resolved too.
 */
function withReal(roots: readonly string[], resolve?: (path: string) => string | null): string[] {
  const out = new Set(roots);
  for (const root of roots) {
    const real = rootOf(resolve?.(root) ?? undefined);
    if (real !== null) {
      out.add(real);
    }
  }
  return [...out];
}

/** Directories a binary may never resolve into, from the runner's env, given and resolved. */
export function untrustedRoots(
  env: Readonly<Record<string, string | undefined>>,
  resolve?: (path: string) => string | null,
): string[] {
  const roots = ["GITHUB_WORKSPACE", "RUNNER_TEMP", "HOME"]
    .map((name) => rootOf(env[name]))
    .filter((value): value is string => value !== null);
  return withReal(roots, resolve);
}

/**
 * The Action's PATH rule for the tamper helper's Python (PS-19, PS-22). The workspace and
 * RUNNER_TEMP are always refused. HOME is refused except under RUNNER_TOOL_CACHE, which is
 * ignored when empty or `/`. Every root is compared given and resolved.
 */
export function actionPathRoots(
  env: Readonly<Record<string, string | undefined>>,
  resolve?: (path: string) => string | null,
): { always: string[]; home: string[]; toolCache: string[] } {
  const pick = (name: string) => {
    const root = rootOf(env[name]);
    return root === null ? [] : withReal([root], resolve);
  };
  return {
    always: [...pick("GITHUB_WORKSPACE"), ...pick("RUNNER_TEMP")],
    home: pick("HOME"),
    toolCache: pick("RUNNER_TOOL_CACHE"),
  };
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/**
 * Absolute path of `tool` from TRUSTED_BIN_DIRS, or null when none qualifies. The returned path
 * is the real path, so a symlink into the workspace is refused, not followed.
 */
export function resolveTrustedBinary(
  tool: TrustedTool,
  env: Readonly<Record<string, string | undefined>>,
  probe: BinaryProbe,
): string | null {
  const roots = untrustedRoots(env, probe.realDir?.bind(probe));
  for (const dir of TRUSTED_BIN_DIRS) {
    const real = probe.realExecutable(`${dir}/${tool}`);
    if (real?.startsWith("/") === true && !roots.some((root) => inside(real, root))) {
      return real;
    }
  }
  return null;
}

/**
 * Apple's `/usr/bin/python3` is the xcrun launcher: without Apple's developer tools it opens an
 * install dialog instead of running, and with them it starts the tools' own Python. On darwin it is
 * never executed (PS-20): a candidate whose real path is the launcher stands for the developer
 * tools' Pythons that exist, which are checked without running anything.
 */
export const APPLE_LAUNCHER = "/usr/bin/python3";
export const APPLE_PYTHONS: readonly string[] = Object.freeze([
  "/Library/Developer/CommandLineTools/usr/bin/python3",
  "/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
]);

/**
 * `real` itself, or on darwin for the launcher the real paths of APPLE_PYTHONS that are
 * executable. `resolve` gives the real path of an executable regular file, else null.
 */
export function withoutAppleLauncher(
  real: string,
  platform: string,
  resolve: (path: string) => string | null,
): string[] {
  if (platform !== "darwin" || real !== APPLE_LAUNCHER) {
    return [real];
  }
  return APPLE_PYTHONS.map(resolve).filter((p): p is string => p !== null && p !== APPLE_LAUNCHER);
}

/**
 * Every `python3` in TRUSTED_BIN_DIRS, in order, that resolves outside the untrusted roots (PS-18):
 * the caller runs them in turn until one meets the floor, so an old `/usr/bin/python3` does not
 * hide a newer one in a later trusted directory. Never from `PATH`.
 */
export function trustedPythons(
  env: Readonly<Record<string, string | undefined>>,
  probe: BinaryProbe,
  platform: string = process.platform,
): string[] {
  const roots = untrustedRoots(env, probe.realDir?.bind(probe));
  const ok = (real: string | null): real is string =>
    real?.startsWith("/") === true && !roots.some((root) => inside(real, root));
  const out: string[] = [];
  for (const dir of TRUSTED_BIN_DIRS) {
    const real = probe.realExecutable(`${dir}/python3`);
    if (ok(real)) {
      out.push(...withoutAppleLauncher(real, platform, (p) => probe.realExecutable(p)).filter(ok));
    }
  }
  return [...new Set(out)];
}

/** True when `path` is inside one of `roots` (absolute, no trailing slash). */
export function insideAny(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => inside(path, root));
}

/**
 * `PATH` for children wouldfail starts itself in Action mode (git's own helpers): the trusted
 * directories only, in the fixed order.
 */
export function trustedPath(): string {
  return TRUSTED_BIN_DIRS.join(":");
}
