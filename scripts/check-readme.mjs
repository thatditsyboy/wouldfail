// README as code (FR-100, FR-124, PLAN §3.6.28 P9-D1, P9-D2, P9-D5): TC-DOCS-001, -002, -014,
// -017 and -026 (the README side), checked without running anything.
//
//   node scripts/check-readme.mjs             pre-release: registered placeholders and the pending
//                                             demo assets are allowed
//   node scripts/check-readme.mjs --release   at release: no placeholder (not even inside an HTML
//                                             comment) and no missing asset
//
// Checks: ≤350 lines; the first screen (OD-13 tagline, `npx wouldfail --demo`, the GIF); required
// sections; ≥5 known limits incl. the two named ones; every percentage or duration in prose links
// study/ or bench/ in the same paragraph (each table row is its own paragraph); every claims-table
// result links bench/, says "not (yet) measured", or is a registered placeholder; the copy rules;
// GIF alt text, screenshot and transcript links; every relative link and anchor resolves; every
// `{{...}}` placeholder in README.md and docs/ is in scripts/placeholder-register.md;
// the workflow block equals Template A apart from the wouldfail-action pin; "What's next" names the
// harnesses `init --agent` names, with init's wording.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { parseArgs } from "node:util";
import { finish, isMain, ROOT } from "./lib/common.mjs";
import {
  anchors,
  links,
  proseBlocks,
  proseLines,
  section,
  stripLinkTargets,
} from "./lib/markdown.mjs";
import {
  checkRoadmap,
  checkWorkflow,
  HARNESS_NAMES,
  normaliseWorkflow,
  README,
  TEMPLATE_A,
} from "./lib/readme-sync.mjs";

export {
  anchors,
  checkRoadmap,
  checkWorkflow,
  HARNESS_NAMES,
  normaliseWorkflow,
  proseBlocks,
  proseLines,
  README,
  section,
  TEMPLATE_A,
};

export const REGISTER = "scripts/placeholder-register.md";
export const REGISTER_HEADING = "## Placeholder register";
export const MAX_LINES = 350;
export const FIRST_SCREEN = 30;
export const TAGLINE =
  "Find the changed lines no test would catch, and the tests a PR weakened, before you merge.";
/** Linked from the README but produced by the demo recording (P9-D3); allowed until release. */
export const PENDING_ASSETS = Object.freeze([
  "docs/assets/demo.gif",
  "docs/assets/demo.png",
  "docs/demo-transcript.md",
]);
export const REQUIRED_SECTIONS = Object.freeze([
  "Try it",
  "Known limits",
  "How it compares",
  "Related tools and credits",
  "What's next",
]);
const PLACEHOLDER = /\{\{[A-Z][A-Z0-9_]*(?::[^{}\s]+)?\}\}/g;
/** Anything that looks like a template slot, except GitHub Actions' `${{ ... }}`. */
const ANY_SLOT = /(?<!\$)\{\{/g;
const PERCENT = /\d+(?:\.\d+)?\s?%/;
const DURATION = /\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|mins?|minutes?|h|hours?)\b/i;
const EVIDENCE = /^(?:\.\/)?(?:study|bench)\/|\/(?:study|bench)\//;
/** Copy rules (TC-DOCS-017, PLAN §10.3 bans, 05c §4), each with what to say when it trips. */
const COPY_RULES = Object.freeze([
  { re: /\u2014/, why: "em dash" },
  { re: /\b(?:revolutionary|seamless(?:ly)?|blazing(?:ly)?|game-?changing)\b/i, why: "hype word" },
  {
    re: /(?<!\bnot )\bthe (?:first|only)\b(?! (?:command|time|line|one|two|three|step))/i,
    why: "a first/only claim",
  },
  { re: /\bnobody else\b/i, why: "a nobody-else claim" },
  { re: /\btype-checks? (?:mutants|breaks)\b/i, why: "a type-check claim (R3)" },
  { re: /\b4\.6\s?[x×]/i, why: "the 4.6x statistic (W-33)" },
  { re: /\bparity\b/i, why: "a harness-parity claim (W-15)" },
  { re: /your agent says the tests pass/i, why: "the banned D18 opener" },
  { re: /\[(?:N|X)\]|\bTODO\b|\bTBD\b/, why: "an unfilled [N] / TODO / TBD" },
]);

/** @typedef {{ release?: boolean }} Options */

/**
 * ≤350 lines, the first screen, required sections and known limits (TC-DOCS-001).
 * @param {string} text
 * @returns {string[]}
 */
export function checkStructure(text) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  const count = text.endsWith("\n") ? lines.length - 1 : lines.length;
  if (count > MAX_LINES) {
    problems.push(`${README}: ${count} lines, more than ${MAX_LINES} (FR-100)`);
  }
  const head = lines.slice(0, FIRST_SCREEN).join("\n");
  if (!head.includes(TAGLINE)) {
    problems.push(`${README}: the D18 tagline is not in the first ${FIRST_SCREEN} lines`);
  }
  if (!head.includes("npx wouldfail --demo")) {
    problems.push(`${README}: \`npx wouldfail --demo\` is not in the first ${FIRST_SCREEN} lines`);
  }
  if (!/!\[[^\]]*\]\([^)]+\.(?:gif|svg)\)/.test(head)) {
    problems.push(`${README}: the demo GIF is not in the first ${FIRST_SCREEN} lines`);
  }
  if (/mutation (?:testing|score)/i.test(head)) {
    problems.push(`${README}: "mutation testing" or "mutation score" on the first screen`);
  }
  for (const heading of REQUIRED_SECTIONS) {
    if (section(text, heading) === null) {
      problems.push(`${README}: missing section "## ${heading}"`);
    }
  }
  const limits = section(text, "Known limits");
  if (limits !== null) {
    const items = limits.lines.filter((l) => /^[-*] /.test(l));
    if (items.length < 5) {
      problems.push(`${README}:${limits.line}: Known limits has ${items.length} items, needs 5`);
    }
    const all = items.join("\n");
    for (const [re, name] of /** @type {const} */ ([
      [/small breaks aren.t real bugs/i, "small breaks aren't real bugs"],
      [/not a sandbox/i, "not a sandbox"],
    ])) {
      if (!re.test(all)) {
        problems.push(`${README}:${limits.line}: Known limits has no "${name}" item`);
      }
    }
  }
  const next = section(text, "What's next");
  if (next !== null && !next.lines.join("\n").includes("label%3Aroadmap")) {
    problems.push(`${README}:${next.line}: What's next has no roadmap-voting link`);
  }
  return problems;
}

/**
 * Every percentage or duration in prose links study/ or bench/ in the same paragraph
 * (FR-100, TC-DOCS-002).
 * @param {string} text
 * @returns {string[]}
 */
export function checkNumbers(text) {
  const problems = [];
  for (const block of proseBlocks(text)) {
    const plain = stripLinkTargets(block.text);
    const hit = PERCENT.exec(plain) ?? DURATION.exec(plain);
    if (hit !== null && !links(block.text).some((l) => EVIDENCE.test(l))) {
      const offset = block.text.slice(0, block.text.indexOf(hit[0])).split("\n").length - 1;
      problems.push(
        `${README}:${block.line + Math.max(0, offset)}: "${hit[0]}" without a link to study/ or bench/ in the same paragraph`,
      );
    }
  }
  return problems;
}

/**
 * Every result in the claims table (`| Area | Result |` under "How it compares") links bench/,
 * says "not (yet) measured", or (before release) is only registered placeholders (TC-DOCS-014).
 * @param {string} text
 * @param {Options} [options]
 * @returns {string[]}
 */
export function checkClaims(text, options = {}) {
  const compares = section(text, "How it compares");
  if (compares === null) {
    return [];
  }
  const header = compares.lines.findIndex((l) => /^\|\s*Area\s*\|\s*Result\s*\|/.test(l));
  if (header === -1) {
    return [`${README}:${compares.line}: no "| Area | Result |" claims table in How it compares`];
  }
  const problems = [];
  for (let i = header + 2; i < compares.lines.length; i++) {
    const row = compares.lines[i] ?? "";
    if (!row.startsWith("|")) {
      break;
    }
    const cells = row.split(/(?<!\\)\|/).slice(1, -1);
    const result = (cells[cells.length - 1] ?? "").trim();
    const measured = links(result).some((l) => EVIDENCE.test(l));
    const unmeasured = /\bnot (?:yet )?measured\b/i.test(result);
    const pending =
      options.release !== true &&
      result.replace(PLACEHOLDER, "").trim() === "" &&
      /\{\{CLAIM:BT-\d+\}\}/.test(result);
    if (!measured && !unmeasured && !pending) {
      problems.push(
        `${README}:${compares.line + 1 + i}: claim "${result}" neither links bench/ nor says "not yet measured"`,
      );
    }
  }
  return problems;
}

/**
 * Copy rules over prose (TC-DOCS-017).
 * @param {string} text
 * @returns {string[]}
 */
export function checkCopy(text) {
  /** @type {string[]} */
  const problems = [];
  proseLines(text).forEach((line, i) => {
    const plain = stripLinkTargets(line);
    for (const rule of COPY_RULES) {
      if (rule.re.test(plain)) {
        problems.push(`${README}:${i + 1}: ${rule.why}`);
      }
    }
  });
  return problems;
}

/**
 * FR-124 / TC-DOCS-026 (README side): the GIF has alt text, and a static screenshot and the text
 * transcript are linked within three lines of it.
 * @param {string} text
 * @returns {string[]}
 */
export function checkGif(text) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /!\[[^\]]*\]\([^)]+\.(?:gif|svg)\)/.test(l));
  if (at === -1) {
    return [`${README}: no GIF`];
  }
  const problems = [];
  if (/!\[\s*\]\([^)]+\.(?:gif|svg)\)/.test(lines[at] ?? "")) {
    problems.push(`${README}:${at + 1}: the GIF has no alt text`);
  }
  const near = lines.slice(at, at + 4).join("\n");
  if (!/\]\([^)]+\.png\)/.test(near)) {
    problems.push(`${README}:${at + 1}: no static screenshot link next to the GIF`);
  }
  if (!near.includes("](docs/demo-transcript.md)")) {
    problems.push(`${README}:${at + 1}: no text transcript link next to the GIF`);
  }
  return problems;
}

/**
 * Every relative link resolves, and every `#anchor` into a markdown file exists. Pending demo
 * assets may be missing until release (P9-D3).
 * @param {string} text
 * @param {string} root
 * @param {Options} [options]
 * @returns {{ problems: string[], pending: string[] }}
 */
export function checkLinks(text, root, options = {}) {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const pending = [];
  const prose = proseLines(text);
  prose.forEach((line, i) => {
    for (const target of links(line.replace(/`[^`]*`/g, ""))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
        continue;
      }
      const hash = target.indexOf("#");
      const path = decodeURIComponent(hash === -1 ? target : target.slice(0, hash));
      const anchor = hash === -1 ? null : target.slice(hash + 1);
      const rel = path === "" ? README : normalize(join(dirname(README), path));
      const where = `${README}:${i + 1}`;
      if (!existsSync(join(root, rel))) {
        if (options.release !== true && PENDING_ASSETS.includes(rel)) {
          pending.push(rel);
        } else {
          problems.push(`${where}: link target ${target} does not exist`);
        }
        continue;
      }
      if (anchor !== null && rel.endsWith(".md") && statSync(join(root, rel)).isFile()) {
        const own = path === "" ? text : readFileSync(join(root, rel), "utf8");
        if (!anchors(own).has(anchor.toLowerCase())) {
          problems.push(`${where}: anchor #${anchor} not found in ${rel}`);
        }
      }
    }
  });
  return { problems, pending: [...new Set(pending)] };
}

/**
 * Placeholders listed in the register section of the notes file, in backticks. An entry ending in
 * `:*}}` (such as `{{SECCMP:*}}`) registers every placeholder with that prefix.
 * @param {string} notes
 * @returns {Set<string>}
 */
export function registeredPlaceholders(notes) {
  const start = notes.indexOf(REGISTER_HEADING);
  if (start === -1) {
    return new Set();
  }
  const rest = notes.slice(start + REGISTER_HEADING.length);
  const end = rest.search(/^## /m);
  const body = end === -1 ? rest : rest.slice(0, end);
  return new Set(body.match(new RegExp(`(?<=\`)${PLACEHOLDER.source}(?=\`)`, "g")) ?? []);
}

/**
 * @param {string} token
 * @param {ReadonlySet<string>} registered
 */
export function isRegistered(token, registered) {
  if (registered.has(token)) {
    return true;
  }
  return [...registered].some((r) => r.endsWith(":*}}") && token.startsWith(r.slice(0, -3)));
}

/**
 * Before release every placeholder is registered; at release none remains anywhere, comments
 * included (P9-D1).
 * @param {ReadonlyArray<{ path: string, text: string }>} files
 * @param {ReadonlySet<string>} registered
 * @param {Options} [options]
 * @returns {string[]}
 */
export function checkPlaceholders(files, registered, options = {}) {
  /** @type {string[]} */
  const problems = [];
  for (const { path, text } of files) {
    text.split(/\r?\n/).forEach((line, i) => {
      if (options.release === true) {
        if (ANY_SLOT.test(line)) {
          problems.push(
            `${path}:${i + 1}: placeholder left at release: ${line.trim().slice(0, 100)}`,
          );
        }
        ANY_SLOT.lastIndex = 0;
        return;
      }
      for (const token of line.match(PLACEHOLDER) ?? []) {
        if (!isRegistered(token, registered)) {
          problems.push(`${path}:${i + 1}: ${token} is not in the register (${REGISTER})`);
        }
      }
    });
  }
  return problems;
}

/**
 * Hand-written markdown under docs/ (placeholders can live there too).
 * @param {string} root
 * @returns {string[]} repo-relative paths
 */
function docsPages(root) {
  if (!existsSync(join(root, "docs"))) {
    return [];
  }
  return readdirSync(join(root, "docs"), { recursive: true, encoding: "utf8" })
    .map((rel) => `docs/${rel.split("\\").join("/")}`)
    .filter((rel) => rel.endsWith(".md"))
    .sort();
}

/**
 * Every check over the checkout at `root`.
 * @param {string} root
 * @param {Readonly<Record<string, string>>} unshipped
 * @param {Options} [options]
 * @returns {{ problems: string[], pending: string[] }}
 */
export function checkReadme(root, unshipped, options = {}) {
  /** @param {string} rel */
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  const text = read(README);
  const register = existsSync(join(root, REGISTER)) ? read(REGISTER) : "";
  const files = [README, ...docsPages(root)].map((path) => ({ path, text: read(path) }));
  const linked = checkLinks(text, root, options);
  return {
    problems: [
      ...checkStructure(text),
      ...checkNumbers(text),
      ...checkClaims(text, options),
      ...checkCopy(text),
      ...checkGif(text),
      ...linked.problems,
      ...checkPlaceholders(files, registeredPlaceholders(register), options),
      ...checkWorkflow(text, read(TEMPLATE_A)),
      ...checkRoadmap(text, unshipped),
    ],
    pending: linked.pending,
  };
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "boolean", default: false } } });
  const { UNSHIPPED_AGENTS } = await import("../src/cli/init/agents.ts");
  const { problems, pending } = checkReadme(ROOT, UNSHIPPED_AGENTS, {
    release: values.release === true,
  });
  const notes = pending.map((p) => `pending demo asset (allowed until --release, P9-D3): ${p}`);
  return finish(values.release ? "check-readme --release" : "check-readme", problems, notes);
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
