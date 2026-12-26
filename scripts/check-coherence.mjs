// Version coherence, quality gate Q22 / TC-REL-019 (PLAN §4.3 step 2.4, R-AG7): every place that
// states wouldfail's version says the same thing as package.json.
//   node scripts/check-coherence.mjs                    the files in this checkout agree
//   node scripts/check-coherence.mjs --version 0.1.0    ... and equal the release being cut
//   node scripts/check-coherence.mjs --cli              ... and `bin/wouldfail.cjs --version` (needs a build)
//
// Sources: package.json (also the esbuild/vitest define behind src/core/version.ts), the Claude
// plugin's plugin.json, the root .claude-plugin/marketplace.json when it exists (Phase 8), every
// SKILL.md `metadata.version` under integrations/, and `wouldfail-version` in action-repo/action.yml
// if that key is ever added. GitHub's action metadata has no version key, so today the action's
// version is the release tag, which the release workflow passes as --version.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { finish, isMain, ROOT } from "./lib/common.mjs";

export const PLUGIN_JSON = "integrations/claude-plugin/.claude-plugin/plugin.json";
export const MARKETPLACE_JSON = ".claude-plugin/marketplace.json";
export const ACTION_YML = "action-repo/action.yml";
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** @typedef {{ source: string, version: string | null }} Stated */

/**
 * `metadata.version` from a SKILL.md front matter block, or null.
 * @param {string} text
 * @returns {string | null}
 */
export function skillVersion(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (match === null) {
    return null;
  }
  const lines = (match[1] ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^metadata:\s*$/.test(l));
  if (start === -1) {
    return null;
  }
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) {
      break;
    }
    const version = /^\s+version:\s*(["']?)([^"'\s#]+)\1\s*(?:#.*)?$/.exec(line);
    if (version !== null) {
      return version[2] ?? null;
    }
  }
  return null;
}

/**
 * Versions a Claude marketplace manifest states: `metadata.version` and each `plugins[].version`
 * whose plugin is named wouldfail. Absent keys state nothing.
 * @param {string} text
 * @returns {Stated[]}
 */
export function marketplaceVersions(text) {
  const doc = /** @type {{ metadata?: { version?: unknown }, plugins?: unknown }} */ (
    JSON.parse(text)
  );
  /** @type {Stated[]} */
  const out = [];
  if (doc.metadata?.version !== undefined) {
    out.push({
      source: `${MARKETPLACE_JSON} metadata.version`,
      version: String(doc.metadata.version),
    });
  }
  const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
  for (const plugin of /** @type {{ name?: unknown, version?: unknown }[]} */ (plugins)) {
    if (plugin.name === "wouldfail" && plugin.version !== undefined) {
      out.push({
        source: `${MARKETPLACE_JSON} plugins[wouldfail].version`,
        version: String(plugin.version),
      });
    }
  }
  return out;
}

/**
 * `wouldfail-version:` at the top level of action.yml, or null when the key is absent.
 * @param {string} text
 */
export function actionYmlVersion(text) {
  const match = /^wouldfail-version:\s*(["']?)([^"'\s#]+)\1\s*(?:#.*)?$/m.exec(text);
  return match === null ? null : (match[2] ?? null);
}

/**
 * @param {string} root
 * @param {string} dir repo-relative
 * @returns {string[]} repo-relative SKILL.md paths, sorted
 */
export function skillFiles(root, dir) {
  if (!existsSync(join(root, dir))) {
    return [];
  }
  return readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .map((rel) => `${dir}/${rel.split("\\").join("/")}`)
    .filter((rel) => rel.endsWith("/SKILL.md"))
    .sort();
}

/**
 * Every version stated in the checkout at `root`.
 * @param {string} [root]
 * @returns {Stated[]}
 */
export function statedVersions(root = ROOT) {
  /** @param {string} rel */
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  /** @param {string} rel */
  const jsonVersion = (rel) => {
    const v = /** @type {{ version?: unknown }} */ (JSON.parse(read(rel))).version;
    return typeof v === "string" ? v : null;
  };
  /** @type {Stated[]} */
  const out = [
    { source: "package.json", version: jsonVersion("package.json") },
    {
      source: PLUGIN_JSON,
      version: existsSync(join(root, PLUGIN_JSON)) ? jsonVersion(PLUGIN_JSON) : null,
    },
  ];
  if (existsSync(join(root, MARKETPLACE_JSON))) {
    out.push(...marketplaceVersions(read(MARKETPLACE_JSON)));
  }
  for (const rel of skillFiles(root, "integrations")) {
    out.push({ source: `${rel} metadata.version`, version: skillVersion(read(rel)) });
  }
  if (existsSync(join(root, ACTION_YML))) {
    const v = actionYmlVersion(read(ACTION_YML));
    if (v !== null) {
      out.push({ source: `${ACTION_YML} wouldfail-version`, version: v });
    }
  }
  return out;
}

/**
 * Problems: a missing or non-semver version anywhere, any source that differs from package.json,
 * and package.json differing from the release version when one is given.
 * @param {readonly Stated[]} stated first entry is package.json
 * @param {string | null} [release] the version being released (action tag without the `v`)
 * @returns {string[]}
 */
export function checkCoherence(stated, release = null) {
  const problems = [];
  const expected = release ?? stated[0]?.version ?? null;
  if (release !== null && !SEMVER.test(release)) {
    problems.push(`--version "${release}" is not a semver version`);
  }
  for (const { source, version } of stated) {
    if (version === null) {
      problems.push(`${source}: no version found`);
    } else if (!SEMVER.test(version)) {
      problems.push(`${source}: "${version}" is not a semver version`);
    } else if (version !== expected) {
      problems.push(
        `${source}: ${version}, expected ${expected} (${release === null ? "package.json" : "--version"})`,
      );
    }
  }
  return problems;
}

/**
 * `bin/wouldfail.cjs --version`, from the built dist/ (the define src/core/version.ts reads).
 * @param {string} root
 */
export function cliVersion(root = ROOT) {
  return execFileSync(process.execPath, [join(root, "bin", "wouldfail.cjs"), "--version"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
}

/**
 * Release mode (`--version`, PLAN §3.6.29 P9-R1): the sources that may be absent during
 * development must exist at a release, and package-lock.json states the version too.
 * @param {string} [root]
 * @returns {{ stated: Stated[], problems: string[] }}
 */
export function releaseSources(root = ROOT) {
  /** @type {Stated[]} */
  const stated = [];
  const problems = [];
  if (!existsSync(join(root, PLUGIN_JSON))) {
    problems.push(`${PLUGIN_JSON} is missing`);
  }
  if (existsSync(join(root, MARKETPLACE_JSON))) {
    const doc = JSON.parse(readFileSync(join(root, MARKETPLACE_JSON), "utf8"));
    const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
    if (!plugins.some((/** @type {{ name?: unknown }} */ p) => p?.name === "wouldfail")) {
      problems.push(`${MARKETPLACE_JSON} lists no wouldfail plugin`);
    }
  } else {
    problems.push(`${MARKETPLACE_JSON} is missing`);
  }
  if (skillFiles(root, "integrations").length === 0) {
    problems.push("no SKILL.md under integrations/");
  }
  const lockPath = join(root, "package-lock.json");
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    stated.push({ source: "package-lock.json version", version: lock.version ?? null });
    stated.push({
      source: 'package-lock.json packages[""].version',
      version: lock.packages?.[""]?.version ?? null,
    });
  }
  return { stated, problems };
}

function main() {
  const { values } = parseArgs({
    options: { version: { type: "string" }, cli: { type: "boolean", default: false } },
  });
  const stated = statedVersions();
  const shape = values.version === undefined ? { stated: [], problems: [] } : releaseSources();
  stated.push(...shape.stated);
  if (values.cli) {
    stated.push({ source: "bin/wouldfail.cjs --version", version: cliVersion() });
  }
  const problems = [...shape.problems, ...checkCoherence(stated, values.version ?? null)];
  const notes = stated.map(({ source, version }) => `${source} = ${version ?? "(none)"}`);
  return finish("check-coherence", problems, notes);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
