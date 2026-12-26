// Release side of thatditsyboy/wouldfail-action (PLAN §4.3, TC-REL-008, TC-ACT-032).
//
// The action repo's release commit is a pure function of a main-repo tag, so the main repo can
// compute its SHA before the commit exists and pin it in `init` (REL-12; the main release passes it
// to the CLI build as WOULDFAIL_ACTION_SHA, scripts/build.mjs `actionPin`):
//
//   tree     action-repo/ at the tag minus .github/ (a workflow's GITHUB_TOKEN may not push
//            workflow files), plus dist/index.mjs and dist/index.mjs.LEGAL.txt from `buildAction`,
//            dist/python/*.py, dist/package.json (so the bundle finds its Python helper) and a
//            THIRD_PARTY_NOTICES.md generated from the bundle's esbuild metafile (M-22)
//   parents  none (an orphan commit; the tag is the only ref to it)
//   author   = committer = github-actions[bot]; date = the tag commit's committer date, in UTC
//   message  "v<x>", unsigned (REL-24a: integrity comes from immutable releases + attestations)
//
// The release asset action-dist-<x>.tar.gz is exactly that tree as a deterministic tar (sorted,
// mode 0644, uid/gid 0, mtime 0). Archives are compared as uncompressed tar bytes.
//
//   node scripts/action-release.mjs stage --version <x> --out <dir>
//       build the bundle and write <dir>/tree/ and <dir>/action-dist-<x>.tar.gz
//   node scripts/action-release.mjs compare --asset <tgz> --rebuilt <tgz>
//       exit 1 unless the two archives hold byte-identical tar streams
//   node scripts/action-release.mjs commit-sha --tree <dir> --date <iso> [--git-dir <dir>]
//       print the release commit SHA (git plumbing); --git-dir keeps the objects for a push
//   node scripts/action-release.mjs dry-run [--version <x>] [--date <iso>]
//       TC-REL-008 phase 7: offline, never pushes, tags or calls the network
import { execFileSync } from "node:child_process";
import { constants, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { buildAction } from "./build.mjs";
import { checkCoherence, statedVersions } from "./check-coherence.mjs";
import { git, isMain, ROOT, readJson } from "./lib/common.mjs";
import { gitCommitSha, pureCommitSha } from "./lib/release-commit.mjs";
import {
  assetName,
  compareAssets,
  readTree,
  sha256,
  stage,
  tempDir,
  treeTar,
} from "./lib/release-tree.mjs";
import { gzip } from "./lib/tar.mjs";

/** @typedef {import("./lib/release-tree.mjs").Tree} Tree */
/** @typedef {import("./lib/release-tree.mjs").Builder} Builder */
/** @typedef {(line: string) => void} Log */

/**
 * The release job's order in one call: compare first, and compute (in the workflow: create and
 * push) the release commit only when the rebuild matches the asset byte for byte.
 * @param {{ asset: Buffer, rebuilt: Buffer, tree: Tree, date: string,
 *   commit?: (input: { tree: Tree, date: string }) => string }} input
 * @returns {{ problems: string[], sha: string | null }}
 */
export function verifyThenCommit({ asset, rebuilt, tree, date, commit = gitCommitSha }) {
  const problems = compareAssets(asset, rebuilt);
  if (problems.length > 0) {
    return { problems, sha: null };
  }
  return { problems, sha: commit({ tree, date }) };
}

/**
 * Tampered copies of a good asset: one byte flipped in the compressed file, and one byte flipped
 * inside dist/index.mjs with the archive rebuilt around it (a well-formed but wrong asset).
 * @param {Buffer} tgz
 * @param {Tree} tree
 * @returns {{ label: string, asset: Buffer }[]}
 */
export function tamperedAssets(tgz, tree) {
  const flipped = Buffer.from(tgz);
  const mid = Math.floor(flipped.length / 2);
  flipped[mid] = (flipped[mid] ?? 0) ^ 0x01;
  const bundle = Buffer.from(tree.get("dist/index.mjs") ?? Buffer.alloc(1));
  const at = Math.floor(bundle.length / 2);
  bundle[at] = (bundle[at] ?? 0) ^ 0x01;
  const rewritten = gzip(treeTar(new Map([...tree, ["dist/index.mjs", bundle]])));
  return [
    { label: "one byte flipped in action-dist.tar.gz", asset: flipped },
    { label: "one byte flipped in dist/index.mjs, archive rebuilt", asset: rewritten },
  ];
}

/**
 * @param {Log} log
 * @param {string[]} problems collects failures
 */
function reporter(log, problems) {
  /** @param {string} name @param {readonly string[]} found @param {string} [note] */
  return (name, found, note = "") => {
    log(
      `dry-run: ${found.length === 0 ? "PASS" : "FAIL"} ${name}${note === "" ? "" : `: ${note}`}`,
    );
    for (const problem of found) {
      log(`dry-run:      ${problem}`);
      problems.push(`${name}: ${problem}`);
    }
  };
}

/**
 * @param {ReturnType<typeof reporter>} step
 * @param {Awaited<ReturnType<typeof stage>>} a
 * @param {Awaited<ReturnType<typeof stage>>} b
 */
function checkReproducible(step, a, b) {
  const bundleA = a.tree.get("dist/index.mjs") ?? Buffer.alloc(0);
  const bundleB = b.tree.get("dist/index.mjs") ?? Buffer.alloc(0);
  step(
    "two clean builds give a byte-identical dist/index.mjs",
    bundleA.equals(bundleB) ? [] : ["dist/index.mjs differs between the two builds"],
    `sha256 ${sha256(bundleA)} (${bundleA.length} bytes)`,
  );
  step(
    "the staged asset is deterministic",
    a.tar.equals(b.tar) && a.tgz.equals(b.tgz) ? [] : ["the two staged archives differ"],
    `tar sha256 ${sha256(a.tar)}, ${a.tree.size} files`,
  );
}

/**
 * @param {ReturnType<typeof reporter>} step
 * @param {Awaited<ReturnType<typeof stage>>} a
 * @param {Awaited<ReturnType<typeof stage>>} b
 * @param {string} date
 */
function checkTamper(step, a, b, date) {
  for (const { label, asset } of tamperedAssets(a.tgz, a.tree)) {
    let committed = false;
    const result = verifyThenCommit({
      asset,
      rebuilt: b.tgz,
      tree: a.tree,
      date,
      commit: () => {
        committed = true;
        return "";
      },
    });
    const found = [];
    if (result.problems.length === 0) {
      found.push("the compare step accepted a tampered asset");
    }
    if (committed) {
      found.push("a release commit was computed for a tampered asset");
    }
    step(
      `tamper: ${label}`,
      found,
      `compare fails before any commit (${result.problems[0] ?? ""})`,
    );
  }
}

/**
 * @param {ReturnType<typeof reporter>} step
 * @param {Awaited<ReturnType<typeof stage>>} a
 * @param {Awaited<ReturnType<typeof stage>>} b
 * @param {string} date
 */
function checkCommitSha(step, a, b, date) {
  const first = gitCommitSha({ tree: a.tree, date });
  const second = gitCommitSha({ tree: readTree(join(b.out, "tree")), date });
  const pure = pureCommitSha(a.tree, date);
  const agree = first === second && first === pure;
  step(
    "the release commit SHA is reproducible",
    agree ? [] : [`git ${first}, git again ${second}, plain-JS ${pure}`],
    `${first} (orphan, date ${date}); the main release passes it as WOULDFAIL_ACTION_SHA`,
  );
}

/**
 * Review M5 / PLAN §3.6.29: the action repo rebuilds the asset from its own checkout path, so the
 * bytes must not depend on where the tree lives. Copies the tracked working tree, plus
 * node_modules (reflinked where the filesystem allows), to a differently named directory at
 * another depth, and stages there with that copy's own script in a child process.
 * @param {{ version: string, root: string, work: string }} input
 * @returns {Buffer} the asset staged from the other path
 */
export function stageElsewhere({ version, root, work }) {
  const copy = join(work, "elsewhere", "deeper", "wouldfail-other-path");
  mkdirSync(copy, { recursive: true });
  for (const rel of git(["ls-files", "-z", "--cached"], root).split("\0")) {
    if (rel === "" || !existsSync(join(root, rel))) {
      continue;
    }
    mkdirSync(dirname(join(copy, rel)), { recursive: true });
    cpSync(join(root, rel), join(copy, rel), { verbatimSymlinks: true });
  }
  if (existsSync(join(root, "node_modules"))) {
    cpSync(join(root, "node_modules"), join(copy, "node_modules"), {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    });
  }
  // `stage` lists action-repo/ with `git ls-files --cached`, so the copy needs an index.
  execFileSync("git", ["init", "-q"], { cwd: copy, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: copy, stdio: "ignore" });
  const out = join(work, "elsewhere-out");
  execFileSync(
    process.execPath,
    [join(copy, "scripts", "action-release.mjs"), "stage", "--version", version, "--out", out],
    { cwd: copy, stdio: ["ignore", "ignore", "pipe"] },
  );
  return readFileSync(join(out, assetName(version)));
}

/**
 * TC-REL-008 in phase 7: the action repo's release job, offline. Builds twice in clean temp dirs,
 * stages, compares, tampers, computes the release commit twice (and once in plain JS), and runs
 * the coherence check. With the real builder it also stages from a second checkout path (review
 * M5). Never pushes, tags, creates a release or touches the network.
 * @param {{ version?: string | undefined, date?: string | undefined, root?: string,
 *   build?: Builder, log?: Log, otherPath?: boolean }} [input]
 * @returns {Promise<string[]>} problems; empty means the dry run passed
 */
export async function dryRun({
  version,
  date,
  root = ROOT,
  build = buildAction,
  log = (l) => process.stdout.write(`${l}\n`),
  otherPath = build === buildAction,
} = {}) {
  const pkg = /** @type {{ version: string }} */ (readJson(join(root, "package.json")));
  const v = version ?? pkg.version;
  const when = date ?? git(["log", "-1", "--format=%cI", "HEAD"], root).trim();
  /** @type {string[]} */
  const problems = [];
  const step = reporter(log, problems);
  log(`dry-run: wouldfail-action v${v}, release date ${when} (offline; nothing is pushed)`);
  step("version coherence (Q22, TC-REL-019)", checkCoherence(statedVersions(root), v));
  log(
    "dry-run: SKIP gh attestation verify --repo thatditsyboy/wouldfail: skipped in dry run (needs the published main release)",
  );
  const work = tempDir("wf-action-dry-run-");
  try {
    const a = await stage({ version: v, out: join(work, "a"), root, build });
    const b = await stage({ version: v, out: join(work, "b"), root, build });
    checkReproducible(step, a, b);
    step("independent rebuild equals the asset (compare step)", compareAssets(a.tgz, b.tgz));
    checkTamper(step, a, b, when);
    checkCommitSha(step, a, b, when);
    if (otherPath) {
      step(
        "a build from another checkout path gives the same asset (review M5)",
        compareAssets(a.tgz, stageElsewhere({ version: v, root, work })),
      );
    }
  } catch (error) {
    step("build and stage", [/** @type {Error} */ (error).message]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  log(
    "dry-run: SKIP push tag, draft release, attestation of dist/index.mjs, v0 move: skipped in dry run",
  );
  log(`dry-run: ${problems.length === 0 ? "ok" : `${problems.length} problem(s)`}`);
  return problems;
}

/**
 * @param {string | undefined} command
 * @param {Record<string, string | undefined>} values
 * @param {Log} log
 * @returns {Promise<number>}
 */
async function run(command, values, log) {
  /** @param {string} flag @returns {string} */
  const need = (flag) => {
    const v = values[flag];
    if (v === undefined || v === "") {
      throw new Error(`${command} needs --${flag}`);
    }
    return v;
  };
  if (command === "stage") {
    const { asset, tar } = await stage({ version: need("version"), out: need("out") });
    log(`action-release: staged ${asset} (tar sha256 ${sha256(tar)})`);
    return 0;
  }
  if (command === "compare") {
    const problems = compareAssets(readFileSync(need("asset")), readFileSync(need("rebuilt")));
    for (const problem of problems) {
      log(`action-release: FAIL ${problem}`);
    }
    log(
      problems.length === 0
        ? "action-release: the rebuild is byte-identical to the asset"
        : "action-release: the asset does not match the rebuild; stopping before any commit",
    );
    return problems.length === 0 ? 0 : 1;
  }
  if (command === "commit-sha") {
    const input = { tree: readTree(need("tree")), date: need("date") };
    const gitDir = values["git-dir"];
    log(gitCommitSha(gitDir === undefined ? input : { ...input, gitDir }));
    return 0;
  }
  if (command === "dry-run") {
    return (await dryRun({ version: values["version"], date: values["date"], log })).length === 0
      ? 0
      : 1;
  }
  throw new Error(
    "usage: action-release.mjs stage|compare|commit-sha|dry-run (see the file header)",
  );
}

if (isMain(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const option = /** @type {const} */ ({ type: "string" });
  const { values } = parseArgs({
    args: rest,
    options: {
      version: option,
      out: option,
      asset: option,
      rebuilt: option,
      tree: option,
      date: option,
      "git-dir": option,
    },
  });
  run(command, values, (line) => process.stdout.write(`${line}\n`)).then(
    (code) => {
      process.exitCode = code;
    },
    (/** @type {unknown} */ error) => {
      process.stderr.write(
        `action-release: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
