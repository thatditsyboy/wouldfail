// P9-D2 (PLAN §3.6.28): the release fills the README's workflow pins, never a person. The README
// shows Template A with `{{SHA:<name>}}` and `{{VERSION}}` placeholders:
//   {{SHA:action}}   the wouldfail-action release commit for this version, the same SHA the release
//                    passes to the CLI build as WOULDFAIL_ACTION_SHA (P7-12, REL-12)
//   {{SHA:<name>}}   the pin of `actions/<name>` in templates/wouldfail.yml, so the README and what
//                    `init --github` writes can never disagree (P9-D2: equal modulo pins)
//   {{VERSION}}      the release version
// Any other `{{SHA:...}}` name is an error, and no `{{SHA:` or `{{VERSION}}` may remain afterwards.
//
//   node scripts/fill-readme-pins.mjs --action-sha <40-hex> --version <x> [--file README.md] [--out FILE]
//
// Without --out the file is rewritten in place. The release job runs it before `npm pack`, so the
// README in the npm tarball carries the real pins; the same filled README is committed after the
// tag (it cannot be in the tag: the action SHA is computed from the tag).
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { finish, isMain, ROOT } from "./lib/common.mjs";

export const TEMPLATE_A = "templates/wouldfail.yml";
const HEX40 = /^[0-9a-f]{40}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Pins of `actions/<name>@<sha>` in a workflow, by name.
 * @param {string} template
 * @returns {Map<string, string>}
 */
export function templatePins(template) {
  /** @type {Map<string, string>} */
  const pins = new Map();
  for (const match of template.matchAll(/uses:\s*actions\/([A-Za-z0-9_.-]+)@([0-9a-f]{40})\b/g)) {
    const name = match[1] ?? "";
    const sha = match[2] ?? "";
    const seen = pins.get(name);
    if (seen !== undefined && seen !== sha) {
      throw new Error(`${TEMPLATE_A} pins actions/${name} to two commits`);
    }
    pins.set(name, sha);
  }
  return pins;
}

/**
 * @param {{ text: string, template: string, actionSha: string, version: string }} input
 * @returns {{ text: string, problems: string[] }}
 */
export function fillPins({ text, template, actionSha, version }) {
  const problems = [];
  if (!HEX40.test(actionSha)) {
    problems.push(`--action-sha "${actionSha}" is not a 40-hex commit SHA`);
  }
  if (!SEMVER.test(version)) {
    problems.push(`--version "${version}" is not a semver version`);
  }
  const pins = templatePins(template);
  const filled = text
    .replace(/\{\{SHA:([^}]*)\}\}/g, (whole, /** @type {string} */ name) => {
      if (name === "action") {
        return actionSha;
      }
      const sha = pins.get(name);
      if (sha === undefined) {
        problems.push(`${whole}: no actions/${name} pin in ${TEMPLATE_A}`);
        return whole;
      }
      return sha;
    })
    .replaceAll("{{VERSION}}", version);
  if (problems.length === 0 && /\{\{SHA:|\{\{VERSION\}\}/.test(filled)) {
    problems.push("a pin placeholder is left after filling");
  }
  return { text: filled, problems };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      "action-sha": { type: "string" },
      version: { type: "string" },
      file: { type: "string", default: "README.md" },
      out: { type: "string" },
    },
  });
  const file = resolve(ROOT, values.file ?? "README.md");
  const { text, problems } = fillPins({
    text: readFileSync(file, "utf8"),
    template: readFileSync(join(ROOT, TEMPLATE_A), "utf8"),
    actionSha: values["action-sha"] ?? "",
    version: values.version ?? "",
  });
  if (problems.length === 0) {
    writeFileSync(values.out ?? file, text);
  }
  const notes = problems.length === 0 ? [`filled ${values.out ?? file}`] : [];
  process.exitCode = finish("fill-readme-pins", problems, notes);
}
