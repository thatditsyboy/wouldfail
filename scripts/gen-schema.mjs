// Quality gate Q11 / TC-CFG-016 / TC-CFG-017 / TC-MUT-082: schema/config.v1.json is generated
// from src/config/schema.ts and schema/report.v1.json from src/core/report-schema.ts. `--check`
// fails when a committed file differs.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, ROOT } from "./lib/common.mjs";

/** @returns {Promise<Record<string, string>>} */
export async function renderSchemas() {
  const { configSchemaText } = await import("../src/config/json-schema.ts");
  const { reportSchemaText } = await import("../src/core/report-schema.ts");
  return {
    "schema/config.v1.json": configSchemaText(),
    "schema/report.v1.json": reportSchemaText(),
  };
}

async function main() {
  const check = process.argv.includes("--check");
  const problems = [];
  const schemas = await renderSchemas();
  for (const [rel, content] of Object.entries(schemas)) {
    const path = join(ROOT, rel);
    if (check) {
      let current = "";
      try {
        current = readFileSync(path, "utf8");
      } catch {
        current = "";
      }
      if (current !== content) {
        problems.push(`${rel} is out of date; run \`node scripts/gen-schema.mjs\``);
      }
    } else {
      writeFileSync(path, content);
    }
  }
  return finish("gen-schema", problems, [
    `${check ? "checked" : "wrote"} ${Object.keys(schemas).length} file(s)`,
  ]);
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
