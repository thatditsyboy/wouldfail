/**
 * The run's directories (02 §2.5 as amended by premortem M2). Every sandbox gets its own
 * `mkdtemp` root, unrelated by name to the others and to the control root, so `cwd/..` from a
 * test reaches only its own root (the owner file, the working copy, its private temp, pycache
 * and home dirs, and the run's own proof files), never another worker's results, the plugin
 * copy or another sandbox. No child environment variable names the control root (M4).
 *
 * ```
 * <tmp>/tmp-<a>/            control root: .owner.json, out/, py/, cache/<n> (runner caches)
 * <tmp>/tmp-<b>/            sandbox 0:    .owner.json, w/ (the copy), t/ (TMPDIR), c/ (pycache),
 *                                         h/ (isolated HOME), .<random> (load and hits files)
 * <tmp>/tmp-<c>/            sandbox 1 ...
 * ```
 */
import type { TreeFs } from "../core/ports.ts";
import { createRoot, deleteRoot, type OwnerRecord, trashRoot, writeOwner } from "./cleanup.ts";
import { type RepairReport, repairSandbox } from "./repair.ts";
import { type Manifest, mirrorNodeModules, packageDirs, remember, seedFiles } from "./seed.ts";
import { deleteTree } from "./tree.ts";
import { maxMtimeSec, SandboxWriter } from "./write.ts";

export interface Sandbox {
  readonly index: number;
  /** The sandbox's run root. */
  readonly root: string;
  /** The working copy: the cwd of every child. */
  readonly dir: string;
  /** TMPDIR/TMP/TEMP for children. */
  readonly temp: string;
  /** PYTHONPYCACHEPREFIX base. */
  readonly pycache: string;
  /** HOME under `--isolate-home`: private to the sandbox, emptied before every run. */
  readonly home: string;
  /** The runner's cache dir (vitest `--cache-dir`, jest `cacheDirectory`): emptied before every run (PE-31). */
  readonly cache: string;
  readonly manifest: Manifest;
  /** Pristine bytes of paths that differ from the repo copy (materialised head content). */
  readonly pristine: Map<string, Buffer>;
  /** Top-level entries the repair walk leaves alone. */
  readonly unmanaged: Set<string>;
  writer: SandboxWriter | null;
  seeded: boolean;
}

export interface RunSpace {
  readonly tmp: string;
  readonly control: string;
  readonly out: string;
  readonly py: string;
  readonly cache: string;
  readonly sandboxes: readonly Sandbox[];
}

export interface SpaceDeps {
  readonly fs: TreeFs;
  /** Realpath of the system temp dir. */
  readonly tmp: string;
  readonly owner: OwnerRecord;
  /** Fresh random hex. */
  readonly random: () => string;
  /** Called with every root as soon as it exists (the reaper must know it). */
  readonly onRoot: (root: string) => void;
}

export function createRunSpace(deps: SpaceDeps, workers: number): RunSpace {
  const { fs } = deps;
  const make = () => {
    const root = createRoot(fs, deps.tmp, deps.owner);
    deps.onRoot(root);
    return root;
  };
  const control = make();
  for (const sub of ["out", "py", "cache"]) {
    fs.mkdirp(`${control}/${sub}`);
  }
  const sandboxes: Sandbox[] = [];
  for (let index = 0; index < workers; index++) {
    const root = make();
    for (const sub of ["w", "t", "c", "h"]) {
      fs.mkdirp(`${root}/${sub}`);
    }
    sandboxes.push({
      index,
      root,
      dir: `${root}/w`,
      temp: `${root}/t`,
      pycache: `${root}/c`,
      home: `${root}/h`,
      cache: `${control}/cache/${index}`,
      manifest: new Map(),
      pristine: new Map(),
      unmanaged: new Set(),
      writer: null,
      seeded: false,
    });
  }
  return {
    tmp: deps.tmp,
    control,
    out: `${control}/out`,
    py: `${control}/py`,
    cache: `${control}/cache`,
    sandboxes,
  };
}

/** Rewrites every owner file (to add the reaper once it runs). */
export function updateOwners(fs: TreeFs, space: RunSpace, owner: OwnerRecord): void {
  for (const root of [space.control, ...space.sandboxes.map((s) => s.root)]) {
    writeOwner(fs, root, owner);
  }
}

export interface SeedRequest {
  readonly repo: string;
  readonly files: readonly string[];
  /**
   * Head materialisation (02 §2.2.1), run by the caller (it needs git) right after the copy.
   * Returns the paths it wrote or deleted.
   */
  readonly materialize?: (dir: string) => {
    readonly written: readonly string[];
    readonly deleted: readonly string[];
  };
  /**
   * Repo-relative paths any run may write: the writer replaces and pads all of them before every
   * run (P4-D16, PE-16), and their newest mtime is where its mtimes start (S9).
   */
  readonly mutated: readonly string[];
  /**
   * Opt-in `sandbox.git: true` (SEC-22): makes a fresh repo of the copy (the caller runs hardened
   * git). Its `.git` is left out of the repair walk.
   */
  readonly gitInit?: (dir: string) => void;
  /** The seed file cap, when a test build lowers it (`SeedInput.maxFiles`). */
  readonly maxFiles?: number;
}

export function seedSandbox(
  fs: TreeFs,
  sandbox: Sandbox,
  request: SeedRequest,
  random: () => string,
): { readonly files: number; readonly bytes: number } {
  const input = {
    fs,
    repo: request.repo,
    dir: sandbox.dir,
    files: request.files,
    ...(request.maxFiles === undefined ? {} : { maxFiles: request.maxFiles }),
  };
  const seeded = seedFiles(input, sandbox.manifest);
  mirrorNodeModules(input, packageDirs(request.files), sandbox.manifest);
  const changed = request.materialize?.(sandbox.dir);
  if (request.gitInit !== undefined) {
    request.gitInit(sandbox.dir);
    sandbox.unmanaged.add(".git");
  }
  for (const rel of [...(changed?.written ?? []), ...(changed?.deleted ?? [])]) {
    remember(fs, sandbox.dir, rel, sandbox.manifest);
    const bytes = fs.readFile(`${sandbox.dir}/${rel}`);
    if (bytes === null) {
      sandbox.pristine.delete(rel);
    } else {
      sandbox.pristine.set(rel, bytes);
    }
  }
  sandbox.writer = new SandboxWriter({
    fs,
    dir: sandbox.dir,
    mutable: request.mutated,
    maxOriginalMtimeSec: maxMtimeSec(fs, sandbox.dir, request.mutated),
    manifest: sandbox.manifest,
    random,
  });
  sandbox.seeded = true;
  return { files: seeded.files, bytes: seeded.bytes };
}

const ROOT_ENTRIES = new Set([".owner.json", "w", "t", "c", "h"]);

export interface BeforeRunOptions {
  /**
   * Keep TMPDIR from the previous run: only baseline run 2 does, so a test that flips on a temp
   * file is caught as flaky (N-B6-1, PE-23).
   */
  readonly keepTemp?: boolean;
}

/**
 * The one step before every run of a sandbox (PE-23, PE-24, PE-31, P4-D16, PE-16). Nothing a
 * test wrote survives into the next run:
 * 1. the working copy is repaired against its manifest: what a test created is removed, what it
 *    changed, replaced or removed is restored (premortem M1);
 * 2. TMPDIR (unless `keepTemp`), pycache, the isolated HOME and the runner's cache are emptied,
 *    and anything left beside the working copy (`cwd/..`) is removed;
 * 3. every mutable file is replaced in one batch, fresh and padded (P4-D16).
 * Returns what step 1 repaired, and in `refused` every path that is still there: one the repair
 * or a wipe could not remove even after clearing flags and modes, or anything found in a wiped
 * folder or beside the working copy right after the wipe. The caller never runs on a sandbox
 * with any (watchdog follow-up on state-reset: a refused delete must not carry on silently).
 */
export function beforeRun(
  fs: TreeFs,
  repo: string,
  sandbox: Sandbox,
  options: BeforeRunOptions = {},
): RepairReport {
  const report = repairSandbox({
    fs,
    repo,
    dir: sandbox.dir,
    manifest: sandbox.manifest,
    pristine: sandbox.pristine,
    unmanaged: sandbox.unmanaged,
  });
  const refused = [...report.refused];
  const kept = options.keepTemp === true;
  const wiped = [sandbox.pycache, sandbox.home, sandbox.cache];
  for (const sub of kept ? wiped : [sandbox.temp, ...wiped]) {
    refused.push(...deleteTree(fs, sub).refused);
    fs.mkdirp(sub);
  }
  for (const name of fs.readdir(sandbox.root) ?? []) {
    if (!ROOT_ENTRIES.has(name)) {
      refused.push(...deleteTree(fs, `${sandbox.root}/${name}`).refused);
    }
  }
  sandbox.writer?.refresh();
  // Just before the spawn: every wiped folder is empty and nothing else is beside the copy. A
  // few readdir calls; it also catches what a process that escaped the last run wrote meanwhile.
  for (const sub of kept ? wiped : [sandbox.temp, ...wiped]) {
    for (const name of fs.readdir(sub)) {
      refused.push(`${sub}/${name}`);
    }
  }
  for (const name of fs.readdir(sandbox.root) ?? []) {
    if (!ROOT_ENTRIES.has(name)) {
      refused.push(`${sandbox.root}/${name}`);
    }
  }
  return { ...report, refused: [...new Set(refused)] };
}

/**
 * Brings a sandbox back to its seeded state and empties its private dirs, without the write
 * batch: what `beforeRun` does first. For callers outside a run (tests, cleanup checks).
 */
export function resetSandbox(fs: TreeFs, repo: string, sandbox: Sandbox): RepairReport {
  const writer = sandbox.writer;
  sandbox.writer = null;
  try {
    return beforeRun(fs, repo, sandbox);
  } finally {
    sandbox.writer = writer;
  }
}

/** Normal cleanup: deletes every root with the `lstat`-safe walk. Returns roots left behind. */
export function removeRunSpace(fs: TreeFs, space: RunSpace): string[] {
  const left: string[] = [];
  for (const root of [...space.sandboxes.map((s) => s.root), space.control]) {
    const report = deleteRoot(fs, root, space.tmp);
    if (report.refused.length > 0 || fs.lstat(root) !== null) {
      left.push(root);
    }
  }
  return left;
}

/** Signal cleanup (R-PM6): one `rename` per root to a fresh trash name; the reaper deletes them. */
export function trashRunSpace(fs: TreeFs, space: RunSpace, random: () => string): string[] {
  const trash: string[] = [];
  for (const root of [space.control, ...space.sandboxes.map((s) => s.root)]) {
    const renamed = trashRoot(fs, root, random());
    trash.push(renamed ?? root);
  }
  return trash;
}
