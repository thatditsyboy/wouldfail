/**
 * `wouldfail schema <name>` (02 §3.3, FR-106): prints a published JSON Schema from the same
 * declarations that generate `schema/*.json`, so the printed and the shipped files are equal.
 * `agent-feedback` ships with `--format agent-json` in v0.1.x (R18, W-39; ruling P6-R6).
 */
import { configSchemaText } from "../config/json-schema.ts";
import { WouldfailError } from "../core/errors.ts";
import { reportSchemaText } from "../core/report-schema.ts";

export const SCHEMA_NAMES = ["report", "config"] as const;

export function schemaText(name: string | undefined): string {
  switch (name) {
    case "report":
      return reportSchemaText();
    case "config":
      return configSchemaText();
    case "agent-feedback":
      throw new WouldfailError(
        "WF-E201",
        "the agent-feedback schema ships with `--format agent-json` in v0.1.x",
        "run `wouldfail schema report` for the report schema",
      );
    default:
      throw new WouldfailError(
        "WF-E201",
        name === undefined
          ? "wouldfail schema needs a name: report or config"
          : `unknown schema ${JSON.stringify(name)}; the names are report and config`,
        "run `wouldfail schema report` or `wouldfail schema config`",
      );
  }
}
