// The pieces of the wouldfail-action release (PLAN §4.3, TC-REL-008, TC-ACT-032) that
// scripts/action-release.mjs drives: assembling the release tree, the deterministic asset, the
// asset comparison and the release commit SHA. See that script's header for the commit rules.
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildAction } from "../build.mjs";
import { git, ROOT, readJson } from "./common.mjs";
import { gunzip, gzip, pathProblem, readTar, tarFiles } from "./tar.mjs";

export const ACTION_REPO = "action-repo";
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** @typedef {Map<string, Buffer>} Tree repo-relative POSIX path → bytes */
/** @typedef {(version: string, outdir: string) => Promise<import("esbuild").Metafile>} Builder */

/** @param {string} version */
export function assetName(version) {
  return `action-dist-${version}.tar.gz`;
}

/** @param {Buffer} data */
export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** @param {string} prefix */
export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Files of action-repo/ that go into the release commit: tracked files only (a stray local file
 * must not change the release SHA, review m2), minus `.github/`. A `dist/` there is refused: it
 * exists only on release commits (REL-22).
 * @param {string} root
 * @returns {Tree}
 */
export function actionRepoFiles(root) {
  const listed = git(["ls-files", "-z", "--cached", "--", ACTION_REPO], root)
    .split("\0")
    .filter((p) => p.length > 0 && existsSync(join(root, p)));
  /** @type {Tree} */
  const out = new Map();
  for (const path of [...new Set(listed)].sort()) {
    const rel = path.slice(ACTION_REPO.length + 1);
    if (rel.startsWith(".github/")) {
      continue;
    }
    if (rel.startsWith("dist/")) {
      throw new Error(`${path}: dist/ is built by the release, never committed (REL-22)`);
    }
    out.set(rel, readFileSync(join(root, path)));
  }
  return out;
}

/**
 * Package names bundled into an esbuild output, from the metafile inputs.
 * @param {import("esbuild").Metafile} metafile
 * @returns {string[]}
 */
export function bundledPackages(metafile) {
  const names = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const parts = input.split("node_modules/");
    const last = parts.length > 1 ? (parts.at(-1) ?? "") : "";
    const match = /^((?:@[^/]+\/)?[^/]+)\//.exec(last);
    if (match !== null) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

const LICENSE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "license", "license.md"];

/**
 * THIRD_PARTY_NOTICES.md for the action repo (M-22, Q20): every bundled package with its version,
 * declared licence and full licence text, from node_modules at `root`.
 * @param {import("esbuild").Metafile} metafile
 * @param {string} version
 * @param {string} [root]
 */
export function noticesFor(metafile, version, root = ROOT) {
  const lines = [
    "# Third-party notices",
    "",
    `\`dist/index.mjs\` in wouldfail-action v${version} is one esbuild bundle. This file is generated`,
    "from that bundle's esbuild metafile by `scripts/action-release.mjs` in",
    "[thatditsyboy/wouldfail](https://github.com/thatditsyboy/wouldfail) (PLAN M-22). wouldfail's own",
    "licence is in `LICENSE`; esbuild's extracted legal comments are in `dist/index.mjs.LEGAL.txt`.",
    "",
  ];
  const packages = bundledPackages(metafile);
  if (packages.length === 0) {
    lines.push("The bundle contains no third-party code.", "");
  }
  for (const name of packages) {
    const dir = join(root, "node_modules", name);
    const pkg = /** @type {{ version?: string, license?: string }} */ (
      readJson(join(dir, "package.json"))
    );
    const file = LICENSE_FILES.find((f) => existsSync(join(dir, f)));
    if (file === undefined) {
      throw new Error(
        `${name}: no licence file in node_modules/${name} (M-22 needs the full text)`,
      );
    }
    const text = readFileSync(join(dir, file), "utf8").trimEnd();
    const fence = text.includes("```") ? "~~~~" : "```";
    lines.push(
      `## ${name} ${pkg.version ?? "?"} (${pkg.license ?? "see text"})`,
      "",
      `${fence}text`,
      text,
      fence,
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * The shipped Python helper files (npm ships `python/` minus tests), as dist/python/<name>.
 * @param {string} root
 * @returns {Tree}
 */
export function pythonFiles(root) {
  /** @type {Tree} */
  const out = new Map();
  for (const name of readdirSync(join(root, "python")).sort()) {
    if (name.endsWith(".py") && lstatSync(join(root, "python", name)).isFile()) {
      out.set(`dist/python/${name}`, readFileSync(join(root, "python", name)));
    }
  }
  return out;
}

/**
 * dist/package.json: lets `findPythonAsset` (src/lang/py/helper.ts), which walks up from the bundle
 * to the first package.json named "wouldfail", find dist/python/ in the action checkout.
 * @param {string} version
 */
export function distManifest(version) {
  return Buffer.from(`${JSON.stringify({ name: "wouldfail", version, private: true }, null, 2)}\n`);
}

/**
 * Builds the action bundle into a fresh temp dir and returns the files the release ships from it.
 * @param {string} version
 * @param {Builder} build
 */
export async function buildBundle(version, build) {
  const outdir = tempDir("wf-action-build-");
  try {
    const metafile = await build(version, outdir);
    /** @type {Tree} */
    const files = new Map([["dist/index.mjs", readFileSync(join(outdir, "index.mjs"))]]);
    if (existsSync(join(outdir, "index.mjs.LEGAL.txt"))) {
      files.set("dist/index.mjs.LEGAL.txt", readFileSync(join(outdir, "index.mjs.LEGAL.txt")));
    }
    return { files, metafile };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

/**
 * The full release tree for `version` from the checkout at `root`.
 * @param {{ version: string, root?: string, build?: Builder }} input
 * @returns {Promise<Tree>}
 */
export async function releaseTree({ version, root = ROOT, build = buildAction }) {
  if (!RELEASE_VERSION.test(version)) {
    throw new Error(`"${version}" is not a release version`);
  }
  const pkg = /** @type {{ version: string }} */ (readJson(join(root, "package.json")));
  if (pkg.version !== version) {
    throw new Error(
      `package.json is ${pkg.version}, not ${version}; release from the matching tag`,
    );
  }
  const tree = actionRepoFiles(root);
  if (!tree.get("LICENSE")?.equals(readFileSync(join(root, "LICENSE")))) {
    throw new Error(`${ACTION_REPO}/LICENSE must be a copy of LICENSE (M-22)`);
  }
  const { files, metafile } = await buildBundle(version, build);
  for (const [path, data] of [...files, ...pythonFiles(root)]) {
    tree.set(path, data);
  }
  tree.set("dist/package.json", distManifest(version));
  tree.set("THIRD_PARTY_NOTICES.md", Buffer.from(noticesFor(metafile, version, root)));
  return new Map([...tree].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** @param {Tree} tree */
export function treeTar(tree) {
  return tarFiles([...tree].map(([path, data]) => ({ path, data })));
}

/**
 * @param {string} dir
 * @param {Tree} tree
 */
export function writeTree(dir, tree) {
  for (const [path, data] of tree) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  }
}

/**
 * Reads a directory back as a Tree. Regular files only: a symlink or anything else is refused.
 * @param {string} dir
 * @returns {Tree}
 */
export function readTree(dir) {
  /** @type {Tree} */
  const out = new Map();
  for (const rel of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
    const path = rel.split("\\").join("/");
    const stat = lstatSync(join(dir, rel));
    if (stat.isDirectory()) {
      continue;
    }
    const problem = stat.isFile() ? pathProblem(path) : `not a regular file: "${path}"`;
    if (problem !== null) {
      throw new Error(problem);
    }
    out.set(path, readFileSync(join(dir, rel)));
  }
  return out;
}

/**
 * `stage`: <out>/tree/ and <out>/action-dist-<x>.tar.gz. <out> must not exist yet or be empty.
 * @param {{ version: string, out: string, root?: string, build?: Builder }} input
 */
export async function stage({ version, out, root = ROOT, build = buildAction }) {
  if (existsSync(out) && readdirSync(out).length > 0) {
    throw new Error(`${out} is not empty`);
  }
  const tree = await releaseTree({ version, root, build });
  writeTree(join(out, "tree"), tree);
  const tar = treeTar(tree);
  const tgz = gzip(tar);
  const asset = join(out, assetName(version));
  writeFileSync(asset, tgz);
  return { tree, tar, tgz, asset, out };
}

/**
 * Differences between two release archives, compared as uncompressed tar streams (the gzip layer
 * may differ between zlib builds). Empty means byte-identical.
 * @param {Buffer} expected the downloaded, attested asset
 * @param {Buffer} actual the independent rebuild
 * @returns {string[]}
 */
export function compareAssets(expected, actual) {
  /** @type {Buffer[]} */
  const tars = [];
  for (const [label, gz] of /** @type {const} */ ([
    ["asset", expected],
    ["rebuild", actual],
  ])) {
    try {
      tars.push(gunzip(gz));
    } catch (error) {
      return [`${label}: not a readable gzip stream (${/** @type {Error} */ (error).message})`];
    }
  }
  const [a = Buffer.alloc(0), b = Buffer.alloc(0)] = tars;
  if (a.equals(b)) {
    return [];
  }
  try {
    return diffEntries(readTar(a), readTar(b));
  } catch (error) {
    return [
      `archives differ and one is not a release archive: ${/** @type {Error} */ (error).message}`,
    ];
  }
}

/**
 * @param {readonly import("./tar.mjs").TarEntry[]} expected
 * @param {readonly import("./tar.mjs").TarEntry[]} actual
 */
function diffEntries(expected, actual) {
  const want = new Map(expected.map((e) => [e.path, e.data]));
  const got = new Map(actual.map((e) => [e.path, e.data]));
  const problems = [];
  for (const [path, data] of want) {
    const other = got.get(path);
    if (other === undefined) {
      problems.push(`${path}: in the asset, missing from the rebuild`);
    } else if (!other.equals(data)) {
      problems.push(
        `${path}: differs (asset ${sha256(data).slice(0, 16)}, rebuild ${sha256(other).slice(0, 16)})`,
      );
    }
  }
  for (const path of got.keys()) {
    if (!want.has(path)) {
      problems.push(`${path}: in the rebuild, missing from the asset`);
    }
  }
  return problems.length > 0 ? problems : ["archive bytes differ (entry order or headers)"];
}
