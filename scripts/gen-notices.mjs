// Quality gate Q20 / TC-REL-021 / M-22: THIRD_PARTY_NOTICES.md is generated from the esbuild
// metafile of the release build (build/meta.json): every package compiled into dist/, with its
// version, licence and full licence text from node_modules. `--check` fails when the committed
// file differs, so a new bundled package cannot ship without its notice. Run after `npm run build`.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { META_PATH } from "./build.mjs";
import { checkMetafile } from "./check-deps.mjs";
import { finish, isMain, ROOT, readJson } from "./lib/common.mjs";

export const NOTICES_PATH = join(ROOT, "THIRD_PARTY_NOTICES.md");
const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;

/**
 * @param {string} name package name
 * @param {string} [dir] where the package is installed
 * @returns {{ name: string, version: string, license: string, text: string }}
 */
export function packageNotice(name, dir = join(ROOT, "node_modules", name)) {
  const pkg = /** @type {{ version?: string, license?: string }} */ (
    readJson(join(dir, "package.json"))
  );
  const file = readdirSync(dir).find((f) => LICENSE_FILE.test(f));
  if (file === undefined) {
    throw new Error(`gen-notices: ${name} has no LICENSE file`);
  }
  // Review m11: a bundled package must say what licence it ships under; "unknown" never passes.
  if (typeof pkg.license !== "string" || pkg.license.trim() === "") {
    throw new Error(`gen-notices: ${name} has no "license" field in its package.json`);
  }
  if (typeof pkg.version !== "string" || pkg.version === "") {
    throw new Error(`gen-notices: ${name} has no "version" field in its package.json`);
  }
  return {
    name,
    version: pkg.version,
    license: pkg.license,
    text: readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n").trim(),
  };
}

/**
 * A backtick fence one longer than the longest backtick run in the text, at least three, so a
 * licence that holds a fence cannot close ours (review m11).
 * @param {string} text
 */
export function fenceFor(text) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * @param {ReadonlyArray<{ name: string, version: string, license: string, text: string }>} notices
 * @returns {string}
 */
export function renderNotices(notices) {
  const lines = [
    "# Third-party notices",
    "",
    "wouldfail has no runtime dependencies. Its release bundle includes the third-party code listed",
    "below, compiled into `dist/` at build time. This file is generated from the esbuild metafile of",
    "the release build by `scripts/gen-notices.mjs` and checked in CI (quality gate Q20); do not",
    "edit it by hand.",
    "",
    "| Package | Version | Licence |",
    "| --- | --- | --- |",
    ...notices.map((n) => `| ${n.name} | ${n.version} | ${n.license} |`),
  ];
  for (const n of notices) {
    lines.push(
      "",
      `## ${n.name} ${n.version}`,
      "",
      `${fenceFor(n.text)}text`,
      n.text,
      fenceFor(n.text),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The notices file for the current build, or null when there is no metafile yet. */
export function expectedNotices() {
  if (!existsSync(META_PATH)) {
    return null;
  }
  const { total } = checkMetafile(/** @type {import("esbuild").Metafile} */ (readJson(META_PATH)));
  return renderNotices(total.map((name) => packageNotice(name)));
}

function main() {
  const expected = expectedNotices();
  if (expected === null) {
    return finish("gen-notices", ["build/meta.json is missing; run `npm run build` first"]);
  }
  if (process.argv.includes("--check")) {
    const actual = readFileSync(NOTICES_PATH, "utf8");
    return finish(
      "gen-notices",
      actual === expected
        ? []
        : [
            "THIRD_PARTY_NOTICES.md differs from the bundle; run `npm run build && node scripts/gen-notices.mjs`",
          ],
    );
  }
  writeFileSync(NOTICES_PATH, expected);
  return finish("gen-notices", [], ["wrote THIRD_PARTY_NOTICES.md"]);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
