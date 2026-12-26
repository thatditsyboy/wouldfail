/**
 * Strict validation of untrusted JSON against the generated report schema (SEC-06, SEC-70).
 * It understands the draft 2020-12 subset `core/report-schema.ts` emits: type, const, enum,
 * minimum, maximum, maxLength, pattern, items, maxItems, properties, required,
 * additionalProperties (false or a schema) and anyOf. Every array and object also gets a hard
 * size cap, because the generated schema leaves most arrays unbounded (SEC-06: "arrays have max
 * counts"). The first problem found is returned, as a JSON path plus a short reason, for logs only.
 */
type Schema = Readonly<Record<string, unknown>>;

/** Keys that are never accepted in an artifact, at any depth (prototype safety, TC-SEC-108c). */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface Limits {
  /** Most items in any one array. */
  readonly maxItems: number;
  /** Most keys in any one object (`timing.perMutantMs` is the only open map). */
  readonly maxKeys: number;
}

export const DEFAULT_LIMITS: Limits = { maxItems: 10_000, maxKeys: 10_000 };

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
  if (expected === "number") {
    return (actual === "number" || actual === "integer") && Number.isFinite(value as number);
  }
  return actual === expected;
}

const patterns = new Map<string, RegExp>();
function regex(source: string): RegExp {
  let compiled = patterns.get(source);
  if (compiled === undefined) {
    compiled = new RegExp(source, "u");
    patterns.set(source, compiled);
  }
  return compiled;
}

function checkScalar(schema: Schema, value: unknown, at: string): string | null {
  if ("const" in schema && schema["const"] !== value) {
    return `${at}: not the expected constant`;
  }
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(value)) {
    return `${at}: not an allowed value`;
  }
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      return `${at}: below the minimum`;
    }
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      return `${at}: above the maximum`;
    }
  }
  if (typeof value === "string") {
    if (typeof schema["maxLength"] === "number" && [...value].length > schema["maxLength"]) {
      return `${at}: too long`;
    }
    if (typeof schema["pattern"] === "string" && !regex(schema["pattern"]).test(value)) {
      return `${at}: does not match the pattern`;
    }
  }
  return null;
}

function checkArray(schema: Schema, value: unknown[], at: string, limits: Limits): string | null {
  const max = typeof schema["maxItems"] === "number" ? schema["maxItems"] : limits.maxItems;
  if (value.length > Math.min(max, limits.maxItems)) {
    return `${at}: too many items`;
  }
  const items = schema["items"] as Schema | undefined;
  if (items !== undefined) {
    for (let i = 0; i < value.length; i++) {
      const problem = check(items, value[i], `${at}[${i}]`, limits);
      if (problem !== null) {
        return problem;
      }
    }
  }
  return null;
}

function checkObject(
  schema: Schema,
  value: Record<string, unknown>,
  at: string,
  limits: Limits,
): string | null {
  const keys = Object.keys(value);
  if (keys.length > limits.maxKeys) {
    return `${at}: too many keys`;
  }
  const properties = (schema["properties"] ?? {}) as Readonly<Record<string, Schema>>;
  for (const key of (schema["required"] ?? []) as readonly string[]) {
    if (!Object.hasOwn(value, key)) {
      return `${at}: missing ${key}`;
    }
  }
  const extra = schema["additionalProperties"];
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      return `${at}: forbidden key`;
    }
    const sub = Object.hasOwn(properties, key) ? properties[key] : undefined;
    const next = sub ?? (typeof extra === "object" && extra !== null ? (extra as Schema) : null);
    if (next === null) {
      if (extra === false) {
        return `${at}: unknown key`;
      }
      continue;
    }
    const problem = check(next, value[key], `${at}.${key}`, limits);
    if (problem !== null) {
      return problem;
    }
  }
  return null;
}

function check(schema: Schema, value: unknown, at: string, limits: Limits): string | null {
  if (Array.isArray(schema["anyOf"])) {
    const branches = schema["anyOf"] as Schema[];
    if (!branches.some((branch) => check(branch, value, at, limits) === null)) {
      return `${at}: matches no allowed shape`;
    }
  }
  if (typeof schema["type"] === "string" && !typeMatches(schema["type"], value)) {
    return `${at}: expected ${schema["type"]}`;
  }
  const scalar = checkScalar(schema, value, at);
  if (scalar !== null) {
    return scalar;
  }
  if (Array.isArray(value)) {
    return checkArray(schema, value, at, limits);
  }
  if (typeof value === "object" && value !== null) {
    return checkObject(schema, value as Record<string, unknown>, at, limits);
  }
  return null;
}

/** The first problem with `value` against `schema`, or null when it is valid. */
export function schemaProblem(
  schema: Schema,
  value: unknown,
  limits: Limits = DEFAULT_LIMITS,
): string | null {
  return check(schema, value, "$", limits);
}
