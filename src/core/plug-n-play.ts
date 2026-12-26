/**
 * Plug'n'Play installs that leave no usable `node_modules` (Yarn 2+, by default; pnpm with
 * `nodeLinker: pnp` and `symlink: false`) give wouldfail no test runner to find or run in a
 * sandbox. v0.1.0 does not support them: `init`, `doctor` and a run stop with WF-E333 and the
 * one-line fix, instead of "the runner is not installed" or a hook that lets every Stop through.
 * pnpm's `nodeLinker: pnp` alone still links the packages into `node_modules` and works, so a
 * `.pnp.cjs` beside a `node_modules` that holds the runner or wouldfail is not refused.
 */
import type { FsPort } from "./ports.ts";

export interface PlugNPlay {
  /** What gave it away, for the message. */
  readonly why: string;
  /** The one-line fix for this package manager. */
  readonly fix: string;
}

const YARN_FIX = "set `nodeLinker: node-modules` in .yarnrc.yml, then run `yarn install`";
const PNPM_FIX = "remove `symlink: false` from pnpm-workspace.yaml, then run `pnpm install`";

/** Packages whose presence in `node_modules` means wouldfail can work there. */
const USABLE = ["vitest", "jest", "wouldfail"];

function text(fs: FsPort, path: string): string | null {
  const bytes = fs.readFile(path);
  return bytes === null ? null : bytes.toString("utf8");
}

const isFile = (fs: FsPort, path: string) => fs.lstat(path)?.kind === "file";

/** The `nodeLinker:` value in .yarnrc.yml, or null when it is not set. */
function yarnLinker(yarnrc: string): string | null {
  const match = /^\s*nodeLinker\s*:\s*["']?([\w-]+)["']?\s*(?:#.*)?$/m.exec(yarnrc);
  return match?.[1] ?? null;
}

/** pnpm's Plug'n'Play without symlinks, from pnpm-workspace.yaml (the only place pnpm reads it). */
function pnpmUnlinked(fs: FsPort, dir: string): boolean {
  const yaml = text(fs, `${dir}/pnpm-workspace.yaml`);
  return (
    yaml !== null &&
    /^\s*nodeLinker\s*:\s*["']?pnp["']?\s*(?:#.*)?$/m.test(yaml) &&
    /^\s*symlink\s*:\s*false\s*(?:#.*)?$/m.test(yaml)
  );
}

/** Yarn's major version from `packageManager`, when package.json names Yarn. */
function yarnMajor(fs: FsPort, dir: string): number | null {
  const pkg = text(fs, `${dir}/package.json`);
  const match = pkg === null ? null : /"packageManager"\s*:\s*"yarn@(\d+)/.exec(pkg);
  return match === null ? null : Number(match[1]);
}

/**
 * Whether the project at `dir` installs with Plug'n'Play and has no usable `node_modules` (none of
 * vitest, jest or wouldfail in it): pnpm with `nodeLinker: pnp` and `symlink: false` in
 * pnpm-workspace.yaml; a `.pnp.cjs` (or `.pnp.js`); `nodeLinker: pnp` in .yarnrc.yml; or Yarn 2+
 * with no `nodeLinker` and no `node_modules`, where Plug'n'Play is Yarn's default. Null otherwise.
 */
export function plugNPlay(fs: FsPort, dir: string): PlugNPlay | null {
  if (USABLE.some((name) => fs.lstat(`${dir}/node_modules/${name}/package.json`) !== null)) {
    return null;
  }
  if (pnpmUnlinked(fs, dir)) {
    return {
      why: "pnpm's nodeLinker is pnp with symlink: false in pnpm-workspace.yaml, so node_modules holds no packages",
      fix: PNPM_FIX,
    };
  }
  for (const name of [".pnp.cjs", ".pnp.js"]) {
    if (isFile(fs, `${dir}/${name}`)) {
      return { why: `${name} is there and node_modules holds no packages`, fix: YARN_FIX };
    }
  }
  const yarnrc = text(fs, `${dir}/.yarnrc.yml`);
  const linker = yarnrc === null ? null : yarnLinker(yarnrc);
  if (linker === "pnp") {
    return { why: "Yarn's nodeLinker is pnp in .yarnrc.yml", fix: YARN_FIX };
  }
  const major = yarnMajor(fs, dir);
  const modern = (major !== null && major >= 2) || yarnrc !== null;
  if (modern && linker === null && fs.lstat(`${dir}/node_modules`) === null) {
    return {
      why: "Yarn 2 or newer without a nodeLinker installs with Plug'n'Play by default, and there is no node_modules",
      fix: YARN_FIX,
    };
  }
  return null;
}

/** The WF-E333 message for a project at `dir` (the caller adds the fix as the hint). */
export function plugNPlayMessage(found: PlugNPlay): string {
  return `this project installs with Plug'n'Play (${found.why}), which wouldfail does not support in v0.1.0: it needs the test runner in node_modules to find and run it`;
}

/**
 * Whether the package.json at `dir` itself declares vitest or jest. `init` refuses Plug'n'Play only
 * then: a Python-only project, or a workspace root whose runners live in its packages, is measured
 * as usual, and a package with no runner in node_modules still gets WF-E333 from the run.
 */
export function declaresJsRunner(fs: FsPort, dir: string): boolean {
  const pkg = text(fs, `${dir}/package.json`);
  if (pkg === null) {
    return false;
  }
  try {
    const parsed = JSON.parse(pkg) as Record<string, unknown>;
    return ["dependencies", "devDependencies", "optionalDependencies"].some((section) => {
      const deps = parsed[section];
      return (
        typeof deps === "object" &&
        deps !== null &&
        ("vitest" in (deps as object) || "jest" in (deps as object))
      );
    });
  } catch {
    return false;
  }
}
