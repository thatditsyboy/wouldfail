// Version bump for a release (PLAN §3.6.29 P9-R1, R-AG7, Q22): every file that states wouldfail's
// version gets the same one, so `check-coherence --version` passes without hand edits.
//   node scripts/set-version.mjs [<version>]
// With no argument it takes package.json's version (run it right after `changeset version`).
// Writes: package.json, package-lock.json (root entries), the Claude plugin.json, the version keys
// .claude-plugin/marketplace.json already has, every SKILL.md `metadata.version` under
// integrations/, and `wouldfail-version` in action-repo/action.yml if that key exists. Then it
// regenerates src/cli/init/embedded.ts, which embeds the skill files.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACTION_YML, MARKETPLACE_JSON, PLUGIN_JSON, skillFiles } from "./check-coherence.mjs";
import { finish, isMain, ROOT } from "./lib/common.mjs";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * SKILL.md text with `metadata.version` in its front matter set to `version` (unchanged if absent).
 * @param {string} text
 * @param {string} version
 */
export function setSkillVersion(text, version) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (match === null) {
    return text;
  }
  const lines = (match[1] ?? "").split("\n");
  const start = lines.findIndex((l) => /^metadata:\s*$/.test(l));
  if (start === -1) {
    return text;
  }
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/^\s/.test(line)) {
      break;
    }
    const m = /^(\s+version:\s*)(["']?)([^"'\s#]+)\2(.*)$/.exec(line);
    if (m !== null) {
      const quote = m[2] === "" ? '"' : (m[2] ?? '"');
      lines[i] = `${m[1]}${quote}${version}${quote}${m[4] ?? ""}`;
      const head = `---\n${lines.join("\n")}\n---\n`;
      return head + text.slice(match[0].length);
    }
  }
  return text;
}

/**
 * JSON text with every `"version": "..."` value replaced. Only for files whose one version key
 * (or keys) all state wouldfail's version; the layout is kept as written.
 * @param {string} text
 * @param {string} version
 */
function replaceJsonVersions(text, version) {
  return text.replace(/("version"\s*:\s*")[^"]*(")/g, `$1${version}$2`);
}

/**
 * Sets every stated version under `root`. Returns the repo-relative files it changed.
 * @param {string} root
 * @param {string} version
 * @returns {string[]}
 */
export function setVersion(root, version) {
  if (!SEMVER.test(version)) {
    throw new Error(`"${version}" is not a semver version`);
  }
  /** @type {string[]} */
  const changed = [];
  /** @param {string} rel @param {(text: string) => string} edit */
  const update = (rel, edit) => {
    const path = join(root, rel);
    if (!existsSync(path)) {
      return;
    }
    const before = readFileSync(path, "utf8");
    const after = edit(before);
    if (after !== before) {
      writeFileSync(path, after);
      changed.push(rel);
    }
  };
  update("package.json", (t) => t.replace(/^(\s{2}"version"\s*:\s*")[^"]*(")/m, `$1${version}$2`));
  update("package-lock.json", (t) => {
    const lock = JSON.parse(t);
    lock.version = version;
    if (lock.packages?.[""] !== undefined) {
      lock.packages[""].version = version;
    }
    return `${JSON.stringify(lock, null, 2)}\n`;
  });
  update(PLUGIN_JSON, (t) => replaceJsonVersions(t, version));
  update(MARKETPLACE_JSON, (t) => {
    const doc = JSON.parse(t);
    let edited = false;
    if (doc.metadata?.version !== undefined) {
      doc.metadata.version = version;
      edited = true;
    }
    for (const plugin of Array.isArray(doc.plugins) ? doc.plugins : []) {
      if (plugin?.name === "wouldfail" && plugin.version !== undefined) {
        plugin.version = version;
        edited = true;
      }
    }
    return edited ? `${JSON.stringify(doc, null, 2)}\n` : t;
  });
  for (const rel of skillFiles(root, "integrations")) {
    update(rel, (t) => setSkillVersion(t, version));
  }
  update(ACTION_YML, (t) =>
    t.replace(/^(wouldfail-version:\s*)(["']?)[^"'\s#]+\2/m, `$1"${version}"`),
  );
  return changed;
}

if (isMain(import.meta.url)) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const version = process.argv[2] ?? pkg.version;
  /** @type {string[]} */
  let changed = [];
  /** @type {string[]} */
  const problems = [];
  try {
    changed = setVersion(ROOT, version);
    execFileSync(process.execPath, [join(ROOT, "scripts", "gen-embedded.mjs")], {
      stdio: "inherit",
    });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = finish("set-version", problems, [
    `version ${version}`,
    ...changed.map((f) => `updated ${f}`),
  ]);
}
