/**
 * A small JSON Schema (2020-12 subset) validator for the schemas we generate: type, enum, const,
 * minimum/maximum, minLength/maxLength, pattern, maxItems, items, properties, required,
 * additionalProperties (false or a schema), anyOf. Returns the list of violations (empty = valid).
 */
type Schema = Readonly<Record<string, unknown>>;

function typeOf(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  return typeof value;
}

function typeMatches(expected: string, value: unknown): boolean {
  const actual = typeOf(value);
  return actual === expected || (expected === "number" && actual === "integer");
}

export function validateJsonSchema(schema: Schema, value: unknown, path = "$"): string[] {
  const errors: string[] = [];
  if (Array.isArray(schema["anyOf"])) {
    const ok = (schema["anyOf"] as Schema[]).some(
      (s) => validateJsonSchema(s, value, path).length === 0,
    );
    if (!ok) {
      errors.push(`${path}: matches no anyOf branch`);
    }
  }
  if (typeof schema["type"] === "string" && !typeMatches(schema["type"], value)) {
    return [...errors, `${path}: expected ${schema["type"]}`];
  }
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(value)) {
    errors.push(`${path}: not in enum`);
  }
  if ("const" in schema && schema["const"] !== value) {
    errors.push(`${path}: not the const`);
  }
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      errors.push(`${path}: below minimum`);
    }
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      errors.push(`${path}: above maximum`);
    }
  }
  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) {
      errors.push(`${path}: too short`);
    }
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) {
      errors.push(`${path}: too long`);
    }
    if (typeof schema["pattern"] === "string" && !new RegExp(schema["pattern"], "u").test(value)) {
      errors.push(`${path}: pattern mismatch`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) {
      errors.push(`${path}: too many items`);
    }
    if (typeof schema["items"] === "object" && schema["items"] !== null) {
      value.forEach((item, i) => {
        errors.push(...validateJsonSchema(schema["items"] as Schema, item, `${path}[${i}]`));
      });
    }
  }
  if (typeOf(value) === "object") {
    const props = (schema["properties"] ?? {}) as Record<string, Schema>;
    const extra = schema["additionalProperties"];
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const sub = Object.hasOwn(props, key) ? props[key] : undefined;
      if (sub === undefined) {
        if (extra === false) {
          errors.push(`${path}.${key}: not allowed`);
        } else if (typeof extra === "object" && extra !== null) {
          errors.push(...validateJsonSchema(extra as Schema, child, `${path}.${key}`));
        }
      } else {
        errors.push(...validateJsonSchema(sub, child, `${path}.${key}`));
      }
    }
    for (const key of (schema["required"] ?? []) as string[]) {
      if (!Object.hasOwn(value as object, key)) {
        errors.push(`${path}.${key}: required`);
      }
    }
  }
  return errors;
}
