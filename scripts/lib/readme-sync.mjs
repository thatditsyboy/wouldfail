// The README parts that must follow other sources (PLAN §3.6.28): the workflow block follows
// Template A (P9-D2) and "What's next" follows `init --agent` (P9-D5).
import { section } from "./markdown.mjs";

export const README = "README.md";
export const TEMPLATE_A = "templates/wouldfail.yml";
/** How each harness `init --agent` knows of is named in prose. A new init entry needs a name here. */
export const HARNESS_NAMES = Object.freeze({
  copilot: "GitHub Copilot",
  gemini: "Gemini CLI",
  "grok-build": "Grok Build",
  opencode: "OpenCode",
  pi: "Pi",
  cursor: "Cursor",
});

const PIN =
  /thatditsyboy\/wouldfail-action@(?:<SHA>|\{\{SHA:action\}\}|[0-9a-f]{40}) # v(?:<VERSION>|\{\{VERSION\}\}|\d+\.\d+\.\d+\S*)/g;

/**
 * Template A and the README block, from `name:` on, with the wouldfail-action pin normalised.
 * @param {string} text
 */
export function normaliseWorkflow(text) {
  const lines = text.replace(PIN, "thatditsyboy/wouldfail-action@<PIN>").split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
  return lines
    .slice(first === -1 ? lines.length : first)
    .map((l) => l.trimEnd())
    .join("\n")
    .trimEnd();
}

/**
 * The README's workflow block equals Template A apart from the wouldfail-action pin (P9-D2).
 * Third-party pins must match exactly, so a Dependabot bump of the template shows up here.
 * @param {string} readme
 * @param {string} template
 * @returns {string[]}
 */
export function checkWorkflow(readme, template) {
  const m = /```ya?ml\r?\n(name: wouldfail\r?\n[\s\S]*?)\r?\n```/.exec(readme);
  if (m === null) {
    return [`${README}: no workflow block starting with "name: wouldfail"`];
  }
  const ours = normaliseWorkflow(m[1] ?? "").split("\n");
  const theirs = normaliseWorkflow(template).split("\n");
  const offset = readme.slice(0, m.index).split("\n").length + 1;
  for (let i = 0; i < Math.max(ours.length, theirs.length); i++) {
    if (ours[i] !== theirs[i]) {
      return [
        `${README}:${offset + i}: workflow block differs from ${TEMPLATE_A}: expected ${JSON.stringify(theirs[i] ?? "(end)")}, found ${JSON.stringify(ours[i] ?? "(end)")}`,
      ];
    }
  }
  return [];
}

/**
 * "What's next" names each harness `init --agent` refuses exactly as init words it (P9-D5): a
 * "planned for v0.1.x" harness under the **Next** group, a "planned for v0.2" one under
 * **After that**, each group heading carrying that wording, and no harness init does not plan.
 * @param {string} text
 * @param {Readonly<Record<string, string>>} unshipped `UNSHIPPED_AGENTS` from src/cli/init/agents.ts
 * @returns {string[]}
 */
export function checkRoadmap(text, unshipped) {
  const next = section(text, "What's next");
  if (next === null) {
    return [];
  }
  /** @type {Record<string, { heading: string, body: string }>} */
  const groups = {};
  /** @type {{ heading: string, body: string } | null} */
  let current = null;
  for (const line of next.lines) {
    const g = /^\*\*(Next|After that)\b/.exec(line);
    if (g !== null) {
      current = { heading: line, body: "" };
      groups[g[1] ?? ""] = current;
    } else if (/^\*\*/.test(line)) {
      current = null;
    } else if (current !== null) {
      current.body += `${line}\n`;
    }
  }
  const where = `${README}:${next.line}`;
  const problems = [];
  const wanted = { "planned for v0.1.x": "Next", "planned for v0.2": "After that" };
  for (const [wording, group] of Object.entries(wanted)) {
    const g = groups[group];
    if (g === undefined) {
      problems.push(`${where}: What's next has no **${group}** group`);
    } else if (!g.heading.includes(wording)) {
      problems.push(`${where}: the **${group}** heading should say "${wording}", as init does`);
    }
  }
  for (const [agent, wording] of Object.entries(unshipped)) {
    const name = /** @type {Record<string, string>} */ (HARNESS_NAMES)[agent];
    if (name === undefined) {
      problems.push(
        `scripts/check-readme.mjs: init knows "${agent}"; add its name to HARNESS_NAMES`,
      );
      continue;
    }
    const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    const group = /** @type {Record<string, string>} */ (wanted)[wording];
    for (const [other, g] of Object.entries(groups)) {
      const named = re.test(g.body);
      if (other === group && !named) {
        problems.push(
          `${where}: init says ${agent} is "${wording}"; name ${name} under **${other}**`,
        );
      } else if (other !== group && named) {
        problems.push(`${where}: ${name} is under **${other}**, but init says "${wording}"`);
      }
    }
  }
  return problems;
}
