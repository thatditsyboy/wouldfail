// Renders templates/*.yml the way `wouldfail init` fills them (TC-INI-002, TC-SEC-101), so CI can
// run actionlint and zizmor on exactly what users commit. The action pin is a fixed stand-in SHA
// (the action repo has no release yet); the default branch is `main`.
//   node scripts/render-templates.mjs <out-dir>
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, ROOT } from "./lib/common.mjs";

export const STAND_IN_SHA = "0".repeat(40);

/**
 * @param {string} text
 * @param {{ sha: string, version: string, branch: string }} fill
 */
export function renderTemplate(text, fill) {
  return text
    .replaceAll(
      "thatditsyboy/wouldfail-action@<SHA> # v<VERSION>",
      `thatditsyboy/wouldfail-action@${fill.sha} # v${fill.version}`,
    )
    .replaceAll("<DEFAULT_BRANCH>", fill.branch);
}

if (isMain(import.meta.url)) {
  const out = process.argv[2];
  if (out === undefined) {
    process.exitCode = finish("render-templates", ["usage: render-templates.mjs <out-dir>"]);
  } else {
    mkdirSync(out, { recursive: true });
    const names = readdirSync(join(ROOT, "templates")).filter((n) => n.endsWith(".yml"));
    for (const name of names) {
      const text = readFileSync(join(ROOT, "templates", name), "utf8");
      writeFileSync(
        join(out, name),
        renderTemplate(text, { sha: STAND_IN_SHA, version: "0.0.0", branch: "main" }),
      );
    }
    process.exitCode = finish("render-templates", [], [`rendered ${names.length} template(s)`]);
  }
}
