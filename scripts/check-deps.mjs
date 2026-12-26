// Quality gate Q2 / TC-REL-003 / TC-REL-004: zero runtime dependencies, bundled third-party code
// limited to the allowlist (02 §5.3), and no install-time scripts in the published package.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, ROOT, readJson } from "./lib/common.mjs";

/** 02 §5.3. Adding a package needs an ADR note and a THIRD_PARTY_NOTICES.md update. */
export const BUNDLE_ALLOWLIST = Object.freeze([
  "@babel/parser",
  "@babel/types",
  "@babel/helper-string-parser",
  "@babel/helper-validator-identifier",
  "picomatch",
  "smol-toml",
]);

/** NFR-10 / REL-30. */
export const MAX_DIRECT = 3;
export const MAX_TOTAL = 15;

/** npm runs these on install (REL-06). */
export const INSTALL_SCRIPTS = Object.freeze([
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
]);

const FORBIDDEN_DEP_FIELDS = Object.freeze([
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "bundleDependencies",
  "bundledDependencies",
]);

/**
 * @param {Record<string, unknown>} pkg parsed package.json
 * @returns {string[]}
 */
export function checkManifest(pkg) {
  const problems = [];
  const deps = pkg["dependencies"];
  if (deps === undefined) {
    problems.push('package.json must declare "dependencies": {} explicitly');
  } else if (typeof deps !== "object" || deps === null || Object.keys(deps).length > 0) {
    problems.push(`package.json "dependencies" must be empty, found ${JSON.stringify(deps)}`);
  }
  for (const field of FORBIDDEN_DEP_FIELDS) {
    if (pkg[field] !== undefined) {
      problems.push(`package.json must not declare "${field}"`);
    }
  }
  const scripts = /** @type {Record<string, unknown>} */ (pkg["scripts"] ?? {});
  for (const name of INSTALL_SCRIPTS) {
    if (scripts[name] !== undefined) {
      problems.push(`package.json must not declare an install-time script "${name}"`);
    }
  }
  if (pkg["gypfile"] !== undefined) {
    problems.push('package.json must not declare "gypfile"');
  }
  return problems;
}

/**
 * Package name for a metafile input path, or undefined for first-party files.
 * @param {string} inputPath
 */
export function packageOf(inputPath) {
  const marker = "node_modules/";
  const at = inputPath.lastIndexOf(marker);
  if (at === -1) {
    return undefined;
  }
  const parts = inputPath.slice(at + marker.length).split("/");
  const first = parts[0] ?? "";
  return first.startsWith("@") ? `${first}/${parts[1] ?? ""}` : first;
}

/**
 * @param {import("esbuild").Metafile} metafile
 * @param {readonly string[]} [allowlist]
 * @returns {{ problems: string[], direct: string[], total: string[] }}
 */
export function checkMetafile(metafile, allowlist = BUNDLE_ALLOWLIST) {
  const total = new Set();
  const direct = new Set();
  for (const [path, input] of Object.entries(metafile.inputs)) {
    const owner = packageOf(path);
    if (owner !== undefined) {
      total.add(owner);
      continue;
    }
    for (const imported of input.imports) {
      const target = packageOf(imported.path);
      if (target !== undefined) {
        direct.add(target);
      }
    }
  }
  const problems = [];
  for (const name of [...total].sort()) {
    if (!allowlist.includes(name)) {
      problems.push(`bundled package "${name}" is not in the allowlist (02 §5.3)`);
    }
  }
  if (direct.size > MAX_DIRECT) {
    problems.push(`${direct.size} directly imported packages, budget is ${MAX_DIRECT}`);
  }
  if (total.size > MAX_TOTAL) {
    problems.push(`${total.size} bundled packages in total, budget is ${MAX_TOTAL}`);
  }
  return { problems, direct: [...direct].sort(), total: [...total].sort() };
}

/**
 * Files npm would publish, from `npm pack --dry-run --json` (no scripts run: .npmrc ignore-scripts).
 * @returns {{ files: string[], unpackedSize: number, size: number }}
 */
export function packDryRun() {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [entry] =
    /** @type {{ files: { path: string }[], unpackedSize: number, size: number }[]} */ (
      JSON.parse(out)
    );
  if (entry === undefined) {
    throw new Error("npm pack --dry-run returned no entry");
  }
  return {
    files: entry.files.map((f) => f.path).sort(),
    unpackedSize: entry.unpackedSize,
    size: entry.size,
  };
}

/**
 * TC-REL-002/003: only allowlisted paths, and nothing that compiles native code at install.
 * @param {readonly string[]} files
 */
export function checkPackedFiles(files) {
  const allowedPrefixes = ["bin/", "dist/", "python/", "schema/", "examples/retry/"];
  const allowedFiles = [
    "package.json",
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
  ];
  const problems = [];
  for (const file of files) {
    const allowed =
      allowedFiles.includes(file) || allowedPrefixes.some((prefix) => file.startsWith(prefix));
    if (!allowed) {
      problems.push(`packed file "${file}" is outside the npm files allowlist (PLAN §5.1)`);
    }
    if (file.endsWith("binding.gyp")) {
      problems.push(`packed file "${file}" would compile native code at install`);
    }
    if (file.startsWith("python/tests/")) {
      problems.push(`packed file "${file}" is a test file`);
    }
    if (file.endsWith(".map")) {
      // The map embeds sourcesContent and would roughly double the bundle's share of the budget.
      problems.push(
        `packed file "${file}" is a sourcemap; keep "!dist/**/*.map" in package.json files`,
      );
    }
  }
  for (const required of ["bin/wouldfail.cjs", "dist/cli.mjs", "LICENSE"]) {
    if (!files.includes(required)) {
      problems.push(`packed tarball is missing "${required}"`);
    }
  }
  return problems;
}

function runtimeTreeProblems() {
  const out = execFileSync("npm", ["ls", "--omit=dev", "--depth=0", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tree = /** @type {{ dependencies?: Record<string, { extraneous?: boolean }> }} */ (
    JSON.parse(out)
  );
  // An extraneous package is on disk but required by nothing in package.json, so it is not a
  // runtime dependency. This happens when node_modules is a link to another checkout's install.
  const names = Object.entries(tree.dependencies ?? {})
    .filter(([, info]) => info.extraneous !== true)
    .map(([name]) => name);
  return names.length === 0
    ? []
    : [`npm ls --omit=dev lists runtime packages: ${names.join(", ")}`];
}

function main() {
  const metaPath = join(ROOT, "build", "meta.json");
  if (!existsSync(metaPath)) {
    return finish("check-deps", ["build/meta.json is missing; run `npm run build` first"]);
  }
  const pkg = /** @type {Record<string, unknown>} */ (readJson(join(ROOT, "package.json")));
  const meta = checkMetafile(/** @type {import("esbuild").Metafile} */ (readJson(metaPath)));
  const packed = packDryRun();
  // npm packs package.json as-is, so checking the source manifest checks the packed one.
  const problems = [
    ...checkManifest(pkg),
    ...meta.problems,
    ...checkPackedFiles(packed.files),
    ...runtimeTreeProblems(),
  ];
  return finish("check-deps", problems, [
    `bundled packages: ${meta.total.length === 0 ? "none" : meta.total.join(", ")}`,
    `directly imported: ${meta.direct.length}/${MAX_DIRECT}, total: ${meta.total.length}/${MAX_TOTAL}`,
    `packed files: ${packed.files.length}`,
  ]);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
