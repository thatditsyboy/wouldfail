/**
 * The public surface (NFR-27, docs/compat.md, TC-DOCS-009): every item a user or a tool can rely
 * on, as `key → descriptor`. A removed key, or a key whose descriptor changed, needs a changelog
 * entry under Breaking, Deprecated or Behaviour change that names the key (TC-DOCS-010).
 */
import { allFlags, COMMANDS } from "../../src/cli/flags.ts";
import { KEYS } from "../../src/config/schema.ts";
import { ERROR_CATALOGUE, EXIT_CODES } from "../../src/core/errors.ts";
import { reportSchema } from "../../src/core/report-schema.ts";
import { REPORT_RULES } from "../../src/report/tamper.ts";

export type Surface = Readonly<Record<string, string>>;

const BT = String.fromCharCode(96);

type Json = { readonly [key: string]: unknown };

/** `summary.caught: integer`, `mutants[].operator: enum(boundary|...)`, one per leaf. */
export function schemaFields(schema: Json, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  const describe = (node: Json): string => {
    if (Array.isArray(node["enum"])) {
      return `enum(${(node["enum"] as unknown[]).map(String).join("|")})`;
    }
    if (Array.isArray(node["anyOf"])) {
      return (node["anyOf"] as Json[]).map(describe).join(" or ");
    }
    const type = typeof node["type"] === "string" ? (node["type"] as string) : "any";
    return type === "array" ? `array of ${describe((node["items"] ?? {}) as Json)}` : type;
  };
  const walk = (node: Json, path: string): void => {
    const variants = Array.isArray(node["anyOf"]) ? (node["anyOf"] as Json[]) : [node];
    const object = variants.find((v) => v["type"] === "object" && v["properties"] !== undefined);
    const array = variants.find((v) => v["type"] === "array");
    if (object !== undefined) {
      for (const [key, child] of Object.entries(object["properties"] as Record<string, Json>)) {
        walk(child, path === "" ? key : `${path}.${key}`);
      }
      if (path !== "") {
        out[path] = variants.length > 1 ? "object or null" : "object";
      }
      return;
    }
    if (array !== undefined && (array["items"] as Json | undefined)?.["type"] === "object") {
      walk(array["items"] as Json, `${path}[]`);
      out[path] = "array";
      return;
    }
    out[path] = describe(node);
  };
  walk(schema, prefix);
  return out;
}

export function currentSurface(): Surface {
  const out: Record<string, string> = {};
  for (const c of COMMANDS) {
    out[`command ${c.name}`] = c.usage;
  }
  for (const f of allFlags().filter((x) => x.hidden !== true)) {
    out[`flag --${f.name}`] = `${f.type}${f.values === undefined ? "" : ` ${f.values.join("|")}`}`;
  }
  for (const [code, meaning] of EXIT_CODES) {
    out[`exit ${code}`] = meaning;
  }
  for (const [code, entry] of Object.entries(ERROR_CATALOGUE)) {
    out[`code ${code}`] = `exit ${entry.exitCode ?? "-"} ${entry.errorClass}`;
  }
  for (const key of KEYS) {
    out[`config ${key.path}`] = JSON.stringify(key.type);
  }
  for (const [path, type] of Object.entries(schemaFields(reportSchema() as Json))) {
    out[`report ${path}`] = type;
  }
  // Rules the report adds itself: no config key, but a tool can match on the rule id.
  for (const rule of REPORT_RULES) {
    out[`rule ${rule}`] = "report";
  }
  out["marker sticky"] = "<!-- wouldfail:sticky -->";
  return out;
}

export interface SurfaceDiff {
  readonly removedOrChanged: readonly string[];
  readonly added: readonly string[];
}

export function diffSurface(before: Surface, after: Surface): SurfaceDiff {
  return {
    removedOrChanged: Object.keys(before)
      .filter((k) => after[k] !== before[k])
      .sort(),
    added: Object.keys(after)
      .filter((k) => !(k in before))
      .sort(),
  };
}

/**
 * Keys that changed with no changelog line naming them under a Breaking, Deprecated or Behaviour
 * change heading. The name is the key without its kind (`summary.caught`, `--format`, `WF-E306`).
 */
export function missingChangelog(diff: SurfaceDiff, changelog: string): string[] {
  const allowed: string[] = [];
  let inSection = false;
  for (const line of changelog.split("\n")) {
    if (/^#{2,4} /.test(line)) {
      inSection = /^#{2,4} (Breaking|Deprecated|Behaviour change)\b/i.test(line);
    } else if (inSection) {
      allowed.push(line);
    }
  }
  const text = allowed.join("\n");
  return diff.removedOrChanged.filter((key) => {
    const name = key.slice(key.indexOf(" ") + 1);
    return !text.includes(`${BT}${name}${BT}`);
  });
}
