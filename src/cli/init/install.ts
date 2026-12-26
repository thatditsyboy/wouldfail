/**
 * Adds wouldfail as an exact-version devDependency before any agent file is written (03 §1.5,
 * SEC-58, R24, TC-INI-006, TC-INI-024, TC-INI-027). The package manager comes from the
 * `packageManager` field, then the lockfile; npm when neither says. This child is the only network
 * use in the CLI; `--no-install` skips it and prints the command instead.
 */
import { joinRepo } from "../../core/paths.ts";
import type { FsPort } from "../../core/ports.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface InstallPlan {
  readonly manager: PackageManager;
  readonly argv: readonly [string, ...string[]];
  /**
   * package.json already lists wouldfail, under any spec (a version, `file:`, `link:`,
   * `workspace:`): it is kept as it is and nothing is installed. Null when it is missing.
   */
  readonly existing: { readonly section: string; readonly spec: string } | null;
}

const SECTIONS = ["devDependencies", "dependencies", "optionalDependencies"] as const;

/** Where package.json already lists wouldfail, and under which spec. */
function existingEntry(pkg: Record<string, unknown>): InstallPlan["existing"] {
  for (const section of SECTIONS) {
    const deps = pkg[section];
    if (typeof deps !== "object" || deps === null || Array.isArray(deps)) {
      continue;
    }
    const spec = (deps as Record<string, unknown>)["wouldfail"];
    if (typeof spec === "string") {
      return { section, spec };
    }
  }
  return null;
}

const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

function readJsonObject(fs: FsPort, path: string): Record<string, unknown> | null {
  const bytes = fs.readFile(path);
  if (bytes === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function fromPackageManagerField(pkg: Record<string, unknown>): PackageManager | null {
  const field = pkg["packageManager"];
  const name = typeof field === "string" ? field.split("@")[0] : undefined;
  return name === "npm" || name === "pnpm" || name === "yarn" || name === "bun" ? name : null;
}

function detect(fs: FsPort, root: string, pkg: Record<string, unknown>): PackageManager {
  const declared = fromPackageManagerField(pkg);
  if (declared !== null) {
    return declared;
  }
  const found = LOCKFILES.find(([file]) => fs.lstat(joinRepo(root, file))?.kind === "file");
  return found?.[1] ?? "npm";
}

/** The package manager for a root whose package.json text is `pkgText` (DX-2's CI steps). */
export function detectManager(fs: FsPort, root: string, pkgText: string): PackageManager {
  let pkg: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(pkgText);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      pkg = parsed as Record<string, unknown>;
    }
  } catch {
    // A broken package.json falls back to the lockfile, then npm.
  }
  return detect(fs, root, pkg);
}

/** The install argv for `manager`; pnpm workspace roots need `-w`. */
export function installArgv(
  manager: PackageManager,
  version: string,
  workspaceRoot = false,
): readonly [string, ...string[]] {
  const spec = `wouldfail@${version}`;
  switch (manager) {
    case "npm":
      return ["npm", "i", "-D", "-E", spec];
    case "pnpm":
      return ["pnpm", "add", "-D", "-E", ...(workspaceRoot ? ["-w"] : []), spec];
    case "yarn":
      return ["yarn", "add", "-D", "-E", spec];
    case "bun":
      return ["bun", "add", "--dev", "--exact", spec];
  }
}

/** The install plan, or null when the repository root has no package.json. */
export function planInstall(fs: FsPort, root: string, version: string): InstallPlan | null {
  const pkg = readJsonObject(fs, joinRepo(root, "package.json"));
  if (pkg === null) {
    return null;
  }
  const manager = detect(fs, root, pkg);
  const workspace = fs.lstat(joinRepo(root, "pnpm-workspace.yaml"))?.kind === "file";
  return {
    manager,
    argv: installArgv(manager, version, workspace),
    existing: existingEntry(pkg),
  };
}

/** The env for the package manager: the caller's env, without unset entries. */
export function installEnv(
  parent: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}
