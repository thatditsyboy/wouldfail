/**
 * Generates schema/config.v1.json from KEYS (02 §3.2, TC-CFG-016/017, Q11). The committed file
 * is drift-checked by `scripts/gen-schema.mjs --check`.
 */
import {
  CALLEE_PATTERN,
  CONFIG_SCHEMA_ID,
  ENV_NAME_PATTERN,
  FINGERPRINT_PATTERN,
  KEYS,
  type KeyDef,
  type KeyType,
} from "./schema.ts";

type JsonSchema = { [key: string]: unknown };

const ITEM_SCHEMA: Readonly<Record<string, JsonSchema>> = {
  glob: { type: "string", minLength: 1, maxLength: 512 },
  envName: { type: "string", pattern: ENV_NAME_PATTERN },
  fingerprint: { type: "string", maxLength: 1024, pattern: FINGERPRINT_PATTERN },
  callee: { type: "string", pattern: CALLEE_PATTERN },
};

function typeSchema(type: KeyType): JsonSchema {
  switch (type.kind) {
    case "enum":
      return { enum: [...type.values] };
    case "boolean":
      return { type: "boolean" };
    case "int":
      return { type: "integer", minimum: type.min, maximum: type.max };
    case "number":
      return { type: "number", minimum: type.min, maximum: type.max };
    case "percent":
      return { type: "number", minimum: 0, maximum: 100 };
    case "intOrAuto":
      return {
        anyOf: [{ const: "auto" }, { type: "integer", minimum: type.min, maximum: type.max }],
      };
    case "uint32OrNull":
      return { anyOf: [{ type: "null" }, { type: "integer", minimum: 0, maximum: 4294967295 }] };
    case "string": {
      const str = { type: "string", maxLength: type.maxLength };
      return type.nullable ? { anyOf: [{ type: "null" }, str] } : str;
    }
    case "stringArray": {
      const arr = { type: "array", maxItems: type.maxItems, items: ITEM_SCHEMA[type.item] };
      return type.nullable ? { anyOf: [{ type: "null" }, arr] } : arr;
    }
  }
}

function leaf(def: KeyDef): JsonSchema {
  const schema: JsonSchema = { description: def.description, ...typeSchema(def.type) };
  if (def.default !== null && def.path !== "$schema") {
    schema["default"] = def.default;
  }
  // Hook-mode clamp (R5): values above 3 are accepted and clamped with WF-W101.
  if (def.path === "hook.maxRounds") {
    delete schema["maximum"];
  }
  if (def.type.kind === "percent") {
    schema["default"] = Math.round((def.default as number) * 1000) / 10;
  }
  return schema;
}

function insert(root: JsonSchema, path: readonly string[], value: JsonSchema): void {
  const [head, ...rest] = path;
  if (head === undefined) {
    return;
  }
  const props = root["properties"] as Record<string, JsonSchema>;
  if (rest.length === 0) {
    props[head] = value;
    return;
  }
  props[head] ??= { type: "object", additionalProperties: false, properties: {} };
  insert(props[head], rest, value);
}

/** The config JSON Schema (draft 2020-12), deterministic key order. */
export function buildConfigSchema(): JsonSchema {
  const root: JsonSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: CONFIG_SCHEMA_ID,
    title: "wouldfail config v1",
    description:
      "wouldfail.config.json (JSON with comments) or [tool.wouldfail] in pyproject.toml. Generated from src/config/schema.ts; do not edit.",
    type: "object",
    additionalProperties: false,
    properties: {},
  };
  for (const def of KEYS) {
    insert(root, def.path.split("."), leaf(def));
  }
  return root;
}

export function configSchemaText(): string {
  return `${JSON.stringify(buildConfigSchema(), null, 2)}\n`;
}
