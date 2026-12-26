// TC-REP-057 (ph6 part, P6-R18): until the v0.1.0 tag the report schema is strict. Every object
// lists every key as required and allows no other key, so a new field fails CI until the fixtures
// and goldens are refreshed; and every committed report fixture and golden validates.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateJsonSchema } from "../harness/json-schema.ts";

const SCHEMA = JSON.parse(readFileSync("schema/report.v1.json", "utf8")) as Record<string, unknown>;

/** Every object schema (one with `properties`), with its JSON pointer. */
function objects(node: unknown, at = "#"): Array<{ at: string; node: Record<string, unknown> }> {
  if (Array.isArray(node)) {
    return node.flatMap((item, i) => objects(item, `${at}/${i}`));
  }
  if (node === null || typeof node !== "object") {
    return [];
  }
  const record = node as Record<string, unknown>;
  const own = "properties" in record ? [{ at, node: record }] : [];
  return [
    ...own,
    ...Object.entries(record).flatMap(([key, value]) => objects(value, `${at}/${key}`)),
  ];
}

describe("TC-REP-057: report schema strictness (P6-R18)", () => {
  it("every object requires every key and allows no other", () => {
    const found = objects(SCHEMA);
    expect(found.length).toBeGreaterThan(10);
    const loose = found.flatMap(({ at, node }) => {
      const keys = Object.keys(node["properties"] as Record<string, unknown>).sort();
      const required = [...((node["required"] as string[] | undefined) ?? [])].sort();
      const problems: string[] = [];
      if (node["additionalProperties"] !== false) {
        problems.push(`${at}: additionalProperties is not false`);
      }
      if (JSON.stringify(keys) !== JSON.stringify(required)) {
        problems.push(`${at}: optional keys ${keys.filter((k) => !required.includes(k))}`);
      }
      return problems;
    });
    expect(loose).toEqual([]);
  });

  it("every committed report fixture and golden validates", () => {
    const goldens = readdirSync("test/golden/reporters").map((name) =>
      join("test/golden/reporters", name, "json.txt"),
    );
    const files = ["test/contract/fixtures/report-v0.1.0.json.txt", ...goldens];
    expect(goldens.length).toBeGreaterThan(10);
    for (const file of files) {
      const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
      expect(validateJsonSchema(SCHEMA, value), file).toEqual([]);
    }
  });
});
