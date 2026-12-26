// Quality gate Q1 / TC-DOCS-024, the parts tsc and Biome cannot enforce on their own:
// - tsconfig.json keeps every 02 §5.4 strictness flag;
// - biome.json keeps the rules Q1 relies on (no any, no default exports, size limits, ...), both
//   at the top level and in every `overrides[]` entry, except the (includes, rule) pairs listed in
//   OVERRIDE_ALLOWLIST;
// - no @ts-ignore / @ts-nocheck anywhere, @ts-expect-error only with a description;
// - every biome-ignore comment carries an explanation;
// - no `any` in a JSDoc type (`@type {any}`, `@param {*} x`, `@returns {any[]}`,
//   `@typedef {Record<string, any>} T`, ...), since Biome does not look inside JSDoc and tsc
//   accepts it under checkJs. Only JSDoc lines count (after `/**`, or a line starting with `*`).
//   A line may opt out only by carrying `any-ok: <reason>`, for example
//   `/** @type {any} any-ok: the vendor typings are wrong, see #12 */`. Types that span several
//   lines are not followed; keep JSDoc types on one line.
// It also prints one warning line (not a failure) per file over MAX_FILE_LINES non-blank lines,
// because Biome's file-size rule is a warning and `biome ci` does not show warnings in its exit
// code (02 §5.4 calls the limit soft). The count approximates Biome's, which skips blank lines.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, listRepoFiles, ROOT, readJson } from "./lib/common.mjs";
import { parseJsonc } from "./lib/jsonc.mjs";

export const REQUIRED_COMPILER_OPTIONS = Object.freeze({
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noPropertyAccessFromIndexSignature: true,
  noFallthroughCasesInSwitch: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  module: "nodenext",
  target: "es2023",
});

/** Biome rule paths that must stay at "error" (or at the given level with options). */
export const REQUIRED_BIOME_RULES = Object.freeze([
  ["suspicious", "noExplicitAny"],
  ["suspicious", "noTsIgnore"],
  ["style", "noDefaultExport"],
  ["style", "useNodejsImportProtocol"],
  ["performance", "noBarrelFile"],
  ["complexity", "noExcessiveLinesPerFunction"],
  ["nursery", "noFloatingPromises"],
]);

const SOURCE_FILE = /\.(ts|mts|cts|tsx|js|mjs|cjs)$/;
export const MAX_FILE_LINES = 400;
// Directives only count at the start of a comment, which is also the only place TypeScript and
// Biome honour them, so prose and messages that mention them are not flagged.
const COMMENT_START = String.raw`(?:\/\/|\/\*+|^\s*\*)\s*`;
const TS_IGNORE = new RegExp(String.raw`${COMMENT_START}@ts-ignore\b`);
const TS_NOCHECK = new RegExp(String.raw`${COMMENT_START}@ts-nocheck\b`);
const TS_EXPECT = new RegExp(String.raw`${COMMENT_START}@ts-expect-error\b(.*)$`);
const BIOME_IGNORE_ALL_ANY = new RegExp(
  String.raw`${COMMENT_START}biome-ignore-all\s+lint\/suspicious\/noExplicitAny\b`,
);
const BIOME_IGNORE = new RegExp(
  String.raw`${COMMENT_START}biome-ignore(?:-all|-start|-end)?\b(.*)$`,
);
const JSDOC_TYPE_TAG =
  /@(?:type|param|returns?|typedef|property|prop|arg|argument|satisfies|this|enum|template)\s*\{/g;
const ANY_OK = /\bany-ok:\s*\S.{2,}/;

/**
 * @param {Record<string, unknown>} options tsconfig compilerOptions
 * @returns {string[]}
 */
export function checkCompilerOptions(options) {
  const problems = [];
  for (const [key, expected] of Object.entries(REQUIRED_COMPILER_OPTIONS)) {
    const actual = options[key];
    const same =
      typeof expected === "string"
        ? String(actual).toLowerCase() === expected
        : actual === expected;
    if (!same) {
      problems.push(`tsconfig.json compilerOptions.${key} must be ${JSON.stringify(expected)}`);
    }
  }
  return problems;
}

/**
 * Overrides that may lower a required rule, keyed by the exact `includes` list and the rule. Keep
 * this minimal: each entry is a place where Q1 deliberately does not apply.
 */
export const OVERRIDE_ALLOWLIST = Object.freeze([
  { includes: ["src/report/index.ts"], rule: "performance.noBarrelFile" },
  { includes: ["vitest.config.ts"], rule: "style.noDefaultExport" },
  { includes: ["test/**"], rule: "complexity.noExcessiveLinesPerFunction" },
]);

/**
 * @typedef {{ enabled?: unknown, rules?: Record<string, unknown> }} BiomeLinter
 * @typedef {{ includes?: unknown, linter?: BiomeLinter }} BiomeOverride
 */

/**
 * Severity a rules object gives one rule, or undefined when it does not mention the rule.
 * @param {Record<string, unknown>} rules
 * @param {string} group
 * @param {string} rule
 */
function ruleLevel(rules, group, rule) {
  const groupValue = rules[group];
  if (typeof groupValue === "string") {
    return groupValue;
  }
  const value = /** @type {Record<string, unknown> | undefined} */ (groupValue)?.[rule];
  return typeof value === "string"
    ? value
    : /** @type {{ level?: string } | undefined} */ (value)?.level;
}

/**
 * Biome must see every source file (review M6): `files.includes` is pinned to exactly this list,
 * and `linter.includes` / `formatter.includes` may not be set, so no `!`/`!!` entry can hide a
 * file under src/, test/, scripts/ or bin/ from the any-ban.
 */
export const FILES_INCLUDES = Object.freeze([
  "**",
  "!!**/dist",
  "!!**/coverage",
  "!!test/fixtures",
  "!!bench/corpus",
  // Generated bench output (reports, logs, normalised JSON), never hand-written source.
  "!!bench/results",
  "!!schema/*.json",
  "!!bench/*.json",
  "!!plan",
  "!!**/*.md",
]);

/**
 * @param {{ files?: { includes?: unknown }, linter?: { includes?: unknown }, formatter?: { includes?: unknown } }} config
 * @returns {string[]}
 */
export function checkBiomeIncludes(config) {
  const problems = [];
  if (JSON.stringify(config.files?.includes) !== JSON.stringify(FILES_INCLUDES)) {
    problems.push(
      `biome.json files.includes must be exactly ${JSON.stringify(FILES_INCLUDES)}; changing it needs a review of check-source (Q1)`,
    );
  }
  for (const key of /** @type {const} */ (["linter", "formatter"])) {
    if (config[key]?.includes !== undefined) {
      problems.push(
        `biome.json ${key}.includes must not be set; it can hide files from the linter (Q1)`,
      );
    }
  }
  return problems;
}

/**
 * @param {unknown} biome parsed biome.json
 * @returns {string[]}
 */
export function checkBiomeRules(biome) {
  const config = /** @type {{ linter?: BiomeLinter, overrides?: unknown }} */ (biome);
  const rules = config.linter?.rules ?? {};
  const problems = [
    ...checkBiomeIncludes(/** @type {Parameters<typeof checkBiomeIncludes>[0]} */ (biome)),
  ];
  if (config.linter?.enabled === false) {
    problems.push("biome.json linter.enabled must not be false");
  }
  for (const [group = "", rule = ""] of REQUIRED_BIOME_RULES) {
    if (ruleLevel(rules, group, rule) !== "error") {
      problems.push(`biome.json linter.rules.${group}.${rule} must be "error"`);
    }
  }
  const overrides = Array.isArray(config.overrides) ? config.overrides : [];
  overrides.forEach((override, index) => {
    problems.push(...checkOverride(/** @type {BiomeOverride} */ (override), index));
  });
  return problems;
}

/**
 * Problems with one `overrides[]` entry: it may not disable the linter or lower a required rule
 * unless the (includes, rule) pair is in OVERRIDE_ALLOWLIST.
 * @param {BiomeOverride} override
 * @param {number} index
 * @returns {string[]}
 */
function checkOverride(override, index) {
  const where = `biome.json overrides[${index}]`;
  if (override.linter?.enabled === false) {
    return [`${where} must not set linter.enabled to false`];
  }
  const rules = override.linter?.rules ?? {};
  const includes = JSON.stringify(override.includes ?? null);
  const problems = [];
  for (const [group = "", rule = ""] of REQUIRED_BIOME_RULES) {
    const level = ruleLevel(rules, group, rule);
    if (level === undefined || level === "error") {
      continue;
    }
    const name = `${group}.${rule}`;
    const allowed = OVERRIDE_ALLOWLIST.some(
      (entry) => entry.rule === name && JSON.stringify(entry.includes) === includes,
    );
    if (!allowed) {
      problems.push(
        `${where} (includes ${includes}) sets ${name} to "${level}"; required rules stay at "error" (Q1)`,
      );
    }
  }
  return problems;
}

/**
 * Comment-level problems in one source file.
 * @param {string} file
 * @param {string} content
 * @returns {string[]}
 */
export function checkComments(file, content) {
  const problems = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const where = `${file}:${i + 1}`;
    if (TS_IGNORE.test(line)) {
      problems.push(
        `${where}: @ts-ignore is not allowed (Q1); fix the type or use a described @ts-expect-error`,
      );
    }
    if (TS_NOCHECK.test(line)) {
      problems.push(`${where}: @ts-nocheck is not allowed (Q1)`);
    }
    const expect = TS_EXPECT.exec(line);
    if (expect !== null && (expect[1] ?? "").replace(/\*\/.*$/, "").trim().length < 3) {
      problems.push(`${where}: @ts-expect-error needs a description`);
    }
    if (BIOME_IGNORE_ALL_ANY.test(line)) {
      problems.push(`${where}: biome-ignore-all may not switch off noExplicitAny (Q1, review m6)`);
    }
    const biome = BIOME_IGNORE.exec(line);
    if (biome !== null) {
      const explanation = (biome[1] ?? "").split(":").slice(1).join(":").trim();
      if (explanation.length < 3) {
        problems.push(`${where}: biome-ignore needs an explanation after the rule name`);
      }
    }
    if (hasJsdocAny(line) && !ANY_OK.test(line)) {
      problems.push(`${where}: JSDoc type uses any or *; name the type, or add "any-ok: <reason>"`);
    }
  }
  return problems;
}

/**
 * True when a JSDoc type tag on this line has `any` or a bare `*` inside its braces.
 * @param {string} line
 */
export function hasJsdocAny(line) {
  const opener = line.indexOf("/**");
  const from = line.trimStart().startsWith("*") ? 0 : opener;
  if (from === -1) {
    return false;
  }
  for (const match of line.slice(from).matchAll(JSDOC_TYPE_TAG)) {
    const type = bracedText(line, from + (match.index ?? 0) + match[0].length - 1);
    if (/\bany\b/.test(type) || /(?:^|[<>(),|[\]\s:])\*(?=$|[<>(),|[\]\s])/.test(type)) {
      return true;
    }
  }
  return false;
}

/**
 * Text inside the balanced braces that open at `open`, up to the end of the line if unbalanced.
 * @param {string} line
 * @param {number} open index of the opening brace
 */
function bracedText(line, open) {
  let depth = 0;
  for (let i = open; i < line.length; i++) {
    if (line[i] === "{") {
      depth++;
    } else if (line[i] === "}" && --depth === 0) {
      return line.slice(open + 1, i);
    }
  }
  return line.slice(open + 1);
}

/**
 * A warning line when a file is over the soft size limit, else undefined.
 * @param {string} file
 * @param {string} content
 */
export function fileSizeWarning(file, content) {
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  return lines > MAX_FILE_LINES
    ? `warning ${file} has ${lines} non-blank lines, over the soft limit of ${MAX_FILE_LINES} (02 §5.4)`
    : undefined;
}

/** Modules that build report output for people or agents (TC-SEC-109 scope, ruling P6-R4). */
const RENDERING =
  /^src\/(?:report\/|hook\/|action\/(?:comment|commands|analyze-mode|report-mode|annotations)\.ts$)/;
const ESCAPE_MODULE = /^src\/render\/escape[^/]*\.ts$/;
const TEMPLATE = /`(?:[^`\\]|\\[\s\S])*`/g;

/**
 * Blanks out comments and ordinary string literals, keeping template literals and the line
 * structure, so the TC-SEC-109 grep sees only code. Good enough for this repo's style; a regex
 * literal holding a quote could confuse it, which would only over-report. The blanked string
 * literals are pushed to `strings` with their offsets.
 * @param {string} content
 * @param {Array<{ body: string, index: number }>} [strings]
 */
function codeOnly(content, strings = []) {
  let out = "";
  let i = 0;
  while (i < content.length) {
    const two = content.slice(i, i + 2);
    const ch = content[i];
    if (two === "//") {
      const end = content.indexOf("\n", i);
      i = end === -1 ? content.length : end;
    } else if (two === "/*") {
      const end = content.indexOf("*/", i + 2);
      const stop = end === -1 ? content.length : end + 2;
      out += content.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < content.length && content[j] !== ch && content[j] !== "\n") {
        j += content[j] === "\\" ? 2 : 1;
      }
      strings.push({ body: content.slice(i + 1, j), index: i });
      out += " ".repeat(j + 1 - i);
      i = j + 1;
    } else if (ch === "`") {
      let j = i + 1;
      while (j < content.length && content[j] !== "`") {
        j += content[j] === "\\" ? 2 : 1;
      }
      out += content.slice(i, j + 1);
      i = j + 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/**
 * TC-SEC-109 (02 A13, §5.4): workflow commands (a line starting with `::`) are built only in
 * `src/render/escape*`, and in the modules that render reports, comments and job logs no template
 * literal may hold a backtick (markdown code) either; those strings come from the escape module.
 * FR-103 diagnostics elsewhere may quote a flag in backticks (ruling P6-R4).
 * @param {string} file
 * @param {string} content
 * @returns {string[]}
 */
export function checkEscapeBoundary(file, content) {
  if (!file.startsWith("src/") || ESCAPE_MODULE.test(file)) {
    return [];
  }
  const problems = [];
  /** @type {Array<{ body: string, index: number }>} */
  const strings = [];
  const code = codeOnly(content, strings);
  const rendering = RENDERING.test(file);
  for (const { body, index } of strings) {
    const line = content.slice(0, index).split("\n").length;
    // Review m3: a plain string can start a command as well as a template literal can. Outside
    // the rendering modules a bare "::" (a test ID separator) is fine; a command name is not.
    if ((rendering ? /^\s*::|\\n\s*::/ : /^\s*::[A-Za-z]|\\n\s*::[A-Za-z]/).test(body)) {
      problems.push(
        `${file}:${line}: a string literal starts with "::"; build workflow commands with src/render/escape-workflow.ts (TC-SEC-109)`,
      );
    } else if ((rendering ? /##\[/ : /##\[[A-Za-z]/).test(body)) {
      // Review dm3: the runner's legacy parser reads `##[` anywhere in a line.
      problems.push(
        `${file}:${line}: a string literal holds "##["; build workflow commands with src/render/escape-workflow.ts (TC-SEC-109)`,
      );
    } else if (rendering && (body.match(/`|\\u0060|\\x60|\\u\{60\}/g) ?? []).length % 2 === 1) {
      // Fixed prose may quote a name in a pair of backticks; an unpaired one wraps a value.
      problems.push(
        `${file}:${line}: a string literal holds an unpaired backtick; build markdown code with src/render/escape-markdown.ts (TC-SEC-109)`,
      );
    }
  }
  for (const match of code.matchAll(TEMPLATE)) {
    const body = match[0].slice(1, -1);
    const line = code.slice(0, match.index ?? 0).split("\n").length;
    // A workflow command is a log line that starts with `::`; `file::name` test IDs are not.
    // `${"::"}` hides the same thing inside an interpolation.
    if (/^\s*::|\\n\s*::|\$\{\s*["']\s*::|##\[[A-Za-z]/.test(body)) {
      problems.push(
        `${file}:${line}: a template literal holds "::" or "##["; build workflow commands with src/render/escape-workflow.ts (TC-SEC-109)`,
      );
    } else if (RENDERING.test(file) && /\\`|\\u0060|\\x60|\\u\{60\}/.test(body)) {
      problems.push(
        `${file}:${line}: a template literal holds a backtick; build markdown code with src/render/escape-markdown.ts (TC-SEC-109)`,
      );
    }
  }
  return problems;
}

function main() {
  const tsconfig = /** @type {{ compilerOptions?: Record<string, unknown> }} */ (
    parseJsonc(readFileSync(join(ROOT, "tsconfig.json"), "utf8"))
  );
  const problems = [
    ...checkCompilerOptions(tsconfig.compilerOptions ?? {}),
    ...checkBiomeRules(readJson(join(ROOT, "biome.json"))),
  ];
  const files = listRepoFiles().filter(
    (f) => SOURCE_FILE.test(f) && !f.startsWith("test/fixtures/") && !f.startsWith("plan/"),
  );
  const notes = [`scanned ${files.length} source files`];
  for (const file of files) {
    const content = readFileSync(join(ROOT, file), "utf8");
    problems.push(...checkComments(file, content), ...checkEscapeBoundary(file, content));
    const warning = fileSizeWarning(file, content);
    if (warning !== undefined && !file.startsWith("bench/corpus/")) {
      notes.push(warning);
    }
  }
  return finish("check-source", problems, notes);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
