import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type ConfigReader, discoverConfig } from "../../../src/config/discover.ts";
import { flagLayer } from "../../../src/config/flags.ts";
import { buildConfigSchema } from "../../../src/config/json-schema.ts";
import { JsoncError, parseJsonc } from "../../../src/config/jsonc.ts";
import { type ConfigValue, KEYS, type KeyDef } from "../../../src/config/schema.ts";
import { readPyprojectConfig } from "../../../src/config/toml.ts";
import { describeType, suggestKey, validateConfig } from "../../../src/config/validate.ts";
import { HARD_DENIED_ENV } from "../../../src/core/env-names.ts";
import { WouldfailError } from "../../../src/core/errors.ts";
import { validateJsonSchema } from "../../harness/json-schema.ts";

function nested(path: string, value: unknown): Record<string, unknown> {
  return path
    .split(".")
    .reverse()
    .reduce<unknown>((acc, key) => ({ [key]: acc }), value) as Record<string, unknown>;
}

function errorOf(fn: () => unknown): WouldfailError {
  try {
    fn();
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a WouldfailError");
}

function reader(files: Record<string, string>, label = ""): ConfigReader & { reads: string[] } {
  const reads: string[] = [];
  return {
    label,
    reads,
    read: (name) => {
      reads.push(name);
      return Object.hasOwn(files, name) ? Buffer.from(files[name] ?? "") : null;
    },
    exists: (name) => Object.hasOwn(files, name),
  };
}

describe("JSONC reader", () => {
  it("accepts comments and trailing commas, keeps string contents", () => {
    expect(parseJsonc('{\n  // c\n  "a": "http://x/*y*/", /* b */\n  "b": [1, 2,],\n}')).toEqual({
      a: "http://x/*y*/",
      b: [1, 2],
    });
  });

  it("reports line and column, and rejects duplicate keys and expressions (TC-CFG-011, TC-CFG-023)", () => {
    const at = (text: string) => {
      try {
        parseJsonc(text);
      } catch (error: unknown) {
        return error instanceof JsoncError ? [error.line, error.column, error.message] : error;
      }
      return null;
    };
    expect(at('{\n  "a": 1\n  "b": 2\n}')).toEqual([3, 3, "expected , or }"]);
    expect(at('{"a": 1, "a": 2}')).toEqual([1, 10, 'duplicate key "a"']);
    expect(at('{"failBelow": process.env.X}')).toEqual([1, 15, 'unexpected character "p"']);
  });

  it("builds null-prototype objects", () => {
    const value = parseJsonc('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    expect(Object.getPrototypeOf(value)).toBeNull();
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("validation", () => {
  it("TC-CFG-008 unknown keys get a dotted suggestion within distance 3", () => {
    expect(errorOf(() => validateConfig({ treshold: 80 }, "wouldfail.config.json")).message).toBe(
      'wouldfail.config.json: unknown key "treshold" (did you mean "thresholds"?)',
    );
    expect(errorOf(() => validateConfig({ thresholds: { warnbelow: 1 } }, "x")).message).toContain(
      'unknown key "thresholds.warnbelow" (did you mean "thresholds.warnBelow"?)',
    );
    const far = errorOf(() => validateConfig({ zzzzzz: 1 }, "x"));
    expect(far.code).toBe("WF-E203");
    expect(far.message).not.toContain("did you mean");
    expect(suggestKey("hook.maxround")).toBe("hook.maxRounds");
  });

  const leaves = KEYS.filter((k) => k.path !== "$schema");

  function badValues(def: KeyDef): unknown[] {
    const t = def.type;
    switch (t.kind) {
      case "enum":
        return ["definitely-not-a-value", 1];
      case "boolean":
        return ["yes", 1];
      case "int":
        return [1.5, t.min - 1, ...(def.path === "hook.maxRounds" ? [] : [t.max + 1]), "5"];
      case "number":
        return [t.min - 1, t.max + 1, "3"];
      case "percent":
        return [101, -1, "80"];
      case "intOrAuto":
        return ["many", t.min - 1, t.max + 1];
      case "uint32OrNull":
        return [-1, 4294967296, "1"];
      case "string":
        return [5, "x".repeat(t.maxLength + 1), ...(t.nullable ? [] : [null])];
      case "stringArray":
        return ["not-an-array", [5], ...(t.nullable ? [] : [null])];
    }
  }

  it.each(leaves.map((k) => [k.path, k] as const))(
    "TC-CFG-009 %s: wrong type or range is WF-E204 naming the path and type",
    (_path, def) => {
      for (const bad of badValues(def)) {
        const error = errorOf(() => validateConfig(nested(def.path, bad), "wouldfail.config.json"));
        expect(error.code).toBe("WF-E204");
        expect(error.exitCode).toBe(2);
        expect(error.message).toContain(`${def.path} must be ${describeType(def.type)}`);
      }
    },
  );

  it.each(leaves.map((k) => [k.path, k] as const))(
    "%s: the default value validates",
    (_path, def) => {
      const value = def.type.kind === "percent" ? Number(def.default) : def.default;
      if (
        value !== null ||
        def.type.kind === "uint32OrNull" ||
        (def.type.kind === "string" && def.type.nullable) ||
        (def.type.kind === "stringArray" && def.type.nullable)
      ) {
        expect(() => validateConfig(nested(def.path, value), "x")).not.toThrow();
      }
    },
  );

  it.each(["__proto__", "constructor", "prototype"])(
    "TC-CFG-010 %s is rejected at any depth, Object.prototype untouched",
    (key) => {
      for (const text of [
        `{"${key}": {"polluted": 1}}`,
        `{"thresholds": {"${key}": 1}}`,
        `{"hook": {"${key}": {"polluted": 1}}}`,
      ]) {
        const error = errorOf(() => validateConfig(parseJsonc(text), "x"));
        expect(error.exitCode).toBe(2);
        expect(error.message).toContain("is not allowed");
      }
      const toml = readPyprojectConfig(`[tool.wouldfail]\n"${key}" = { polluted = 1 }\n`);
      expect(errorOf(() => validateConfig(toml.value, "pyproject.toml")).exitCode).toBe(2);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    },
  );

  it("TC-CFG-019 hook.maxRounds: above 3 is clamped with WF-W101, 3 is silent, below 1 is WF-E204", () => {
    const clamped = validateConfig({ hook: { maxRounds: 10 } }, "x");
    expect(clamped.layer.get("hook.maxRounds")).toBe(3);
    expect(clamped.advisories.map((a) => [a.code, a.message])).toEqual([
      ["WF-W101", "hook.maxRounds clamped to 3 (was 10)"],
    ]);
    expect(validateConfig({ hook: { maxRounds: 3 } }, "x").advisories).toEqual([]);
    for (const bad of [0, -1, 2.5]) {
      expect(errorOf(() => validateConfig({ hook: { maxRounds: bad } }, "x")).code).toBe("WF-E204");
    }
  });

  it("TC-CFG-025 05b keys: operators.constant and thresholds.fileFloor are additive", () => {
    const constant = KEYS.find((k) => k.path === "operators.constant");
    const floor = KEYS.find((k) => k.path === "thresholds.fileFloor");
    expect([constant?.type.kind, constant?.default]).toEqual(["boolean", true]);
    expect([floor?.type, floor?.default]).toEqual([
      { kind: "enum", values: ["warn", "fail", "off"] },
      "warn",
    ]);
    expect(
      validateConfig(
        { operators: { constant: false }, thresholds: { fileFloor: "off" } },
        "x",
      ).layer.get("thresholds.fileFloor"),
    ).toBe("off");
    expect(
      errorOf(() => validateConfig({ thresholds: { fileFloor: "never" } }, "x")).message,
    ).toContain("thresholds.fileFloor");
    expect(
      errorOf(() => validateConfig({ operators: { constant: "yes" } }, "x")).message,
    ).toContain("operators.constant");
    const old = {
      mode: "gate",
      thresholds: { warnBelow: 80, failBelow: 60, minMutants: 5 },
      operators: { boundary: true },
    };
    expect(() => validateConfig(old, "x")).not.toThrow();
    const schema = buildConfigSchema();
    expect(validateJsonSchema(schema, old)).toEqual([]);
  });

  it("TC-CFG-026 skipCalls patterns whose first segment is a wildcard are WF-E204", () => {
    const schema = buildConfigSchema();
    for (const bad of [["*"], ["*.info"], ["*foo"], ["metrics.*", "*"]]) {
      const error = errorOf(() => validateConfig({ skipCalls: bad }, "wouldfail.config.json"));
      expect(error.code).toBe("WF-E204");
      expect(error.message).toContain(`skipCalls[${bad.length - 1}]`);
      expect(validateJsonSchema(schema, { skipCalls: bad })).not.toEqual([]);
    }
    for (const good of [["metrics.*"], ["audit.log"], ["self.log.*", "print"]]) {
      expect(validateConfig({ skipCalls: good }, "x").layer.get("skipCalls")).toEqual(good);
      expect(validateJsonSchema(schema, { skipCalls: good })).toEqual([]);
    }
  });

  it("percent values normalise: 80 and 0.8 are both 80%", () => {
    expect(
      validateConfig({ thresholds: { warnBelow: 80 } }, "x").layer.get("thresholds.warnBelow"),
    ).toBe(0.8);
    expect(
      validateConfig({ thresholds: { warnBelow: 0.8 } }, "x").layer.get("thresholds.warnBelow"),
    ).toBe(0.8);
    expect(
      validateConfig({ thresholds: { warnBelow: 1 } }, "x").layer.get("thresholds.warnBelow"),
    ).toBe(1);
  });

  it.each(HARD_DENIED_ENV.map((n) => n.replace("*", "X")))(
    "env.pass: hard-denied %s is WF-E204 in config and as a flag (OQ-21)",
    (name) => {
      expect(errorOf(() => validateConfig({ env: { pass: [name] } }, "x")).code).toBe("WF-E204");
      expect(errorOf(() => flagLayer({ "pass-env": [name] })).code).toBe("WF-E204");
    },
  );

  it("env.pass globs that could admit a hard-denied name are refused", () => {
    for (const glob of ["GITHUB_*", "*TOKEN", "ACTIONS_*", "*"]) {
      expect(errorOf(() => validateConfig({ env: { pass: [glob] } }, "x")).code).toBe("WF-E204");
    }
    expect(
      validateConfig({ env: { pass: ["MYAPP_*", "DATABASE_URL"] } }, "x").layer.get("env.pass"),
    ).toEqual(["MYAPP_*", "DATABASE_URL"]);
  });
});

describe("flags", () => {
  it("coerce like config values and report bad values as WF-E201", () => {
    const layer = flagLayer({
      "warn-below": "90",
      concurrency: "auto",
      "max-mutants": "20",
      exclude: ["a/**", "b/**"],
      "strict-baseline": true,
    });
    expect(Object.fromEntries(layer)).toEqual({
      "thresholds.warnBelow": 0.9,
      concurrency: "auto",
      maxMutants: 20,
      exclude: ["a/**", "b/**"],
    });
    for (const [flag, value] of [
      ["budget", "9"],
      ["budget", "3601"],
      ["seed", "-1"],
      ["seed", "4294967296"],
      ["seed", "x"],
      ["mode", "loud"],
    ] as const) {
      const error = errorOf(() => flagLayer({ [flag]: value }));
      expect(error.code).toBe("WF-E201");
      expect(error.message).toContain(`--${flag}`);
    }
    expect(flagLayer({ budget: "10" }).get("budget")).toBe(10);
    expect(flagLayer({ budget: "3600" }).get("budget")).toBe(3600);
  });
});

describe("TC-SEC-108 config fuzz", () => {
  it("arbitrary documents give only typed errors and never pollute prototypes", () => {
    const keys = fc.constantFrom(
      ...KEYS.map((k) => k.path.split(".")[0] ?? ""),
      "__proto__",
      "constructor",
      "prototype",
      "x",
    );
    const doc = fc.letrec((tie) => ({
      value: fc.oneof(
        { maxDepth: 3 },
        fc.jsonValue(),
        tie("object"),
        fc.array(tie("value"), { maxLength: 3 }),
      ),
      object: fc.dictionary(keys, tie("value"), { maxKeys: 5 }),
    }));
    fc.assert(
      fc.property(doc.object, fc.jsonValue(), (object, value) => {
        for (const candidate of [object, value]) {
          try {
            validateConfig(parseJsonc(JSON.stringify(candidate)), "fuzz");
          } catch (error: unknown) {
            expect(error).toBeInstanceOf(WouldfailError);
          }
        }
        expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain("polluted");
        expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      }),
      { numRuns: 1500 },
    );
  });

  it("random text through the JSONC and TOML readers gives only JsoncError or typed errors", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        for (const files of [{ "wouldfail.config.json": text }, { "pyproject.toml": text }]) {
          try {
            const found = discoverConfig(reader(files));
            validateConfig(found.raw ?? {}, found.origin);
          } catch (error: unknown) {
            expect(error).toBeInstanceOf(WouldfailError);
          }
        }
      }),
      { numRuns: 1500 },
    );
  });

  it("denied env names never pass, whatever the casing or glob", () => {
    fc.assert(
      fc.property(fc.constantFrom(...HARD_DENIED_ENV), fc.boolean(), (entry, lower) => {
        const name = entry.replace("*", "ANY");
        const candidate = lower ? name.toLowerCase() : name;
        let passed: ConfigValue | undefined;
        try {
          passed = validateConfig({ env: { pass: [candidate] } }, "x").layer.get("env.pass");
        } catch {
          passed = undefined;
        }
        expect(passed).toBeUndefined();
      }),
    );
  });
});

describe("phase 1 review M4, m3, m4", () => {
  it.each([
    "ACTIONS_ID_TOKEN_REQUEST_*",
    "ACTIONS_RUNTIME*",
    "DYLD_INSERT*",
    "dyld_*",
    "*_TOKEN",
    "GH_*",
    "LD_PRE*",
  ])("M4: %s matches only denied names and is refused with a what and a fix", (glob) => {
    const error = errorOf(() => validateConfig({ env: { pass: [glob] } }, "wouldfail.config.json"));
    expect(error.code).toBe("WF-E204");
    expect(error.hint).toContain("env.pass");
  });

  it("M4: globs that cannot reach a denied name stay allowed", () => {
    for (const glob of ["MYAPP_*", "DATABASE_URL", "ACT_*", "LDX_*"]) {
      expect(() => validateConfig({ env: { pass: [glob] } }, "x")).not.toThrow();
    }
  });

  it("M4 property: a glob that admits a name under a denied prefix is always refused", () => {
    const prefixes = HARD_DENIED_ENV.filter((e) => e.endsWith("*")).map((e) => e.slice(0, -1));
    fc.assert(
      fc.property(
        fc.constantFrom(...prefixes),
        fc.stringMatching(/^[A-Z_]{0,8}$/),
        fc.boolean(),
        (prefix, tail, star) => {
          const glob = `${prefix}${tail}${star ? "*" : ""}`;
          expect(errorOf(() => validateConfig({ env: { pass: [glob] } }, "x")).code).toBe(
            "WF-E204",
          );
        },
      ),
    );
  });

  it("m3: the fix line names the file the bad value came from", () => {
    const error = errorOf(() => validateConfig({ budget: "x" }, "pyproject.toml [tool.wouldfail]"));
    expect(error.hint).toContain("pyproject.toml [tool.wouldfail]");
  });

  it("m4: a non-finite number is shown as such", () => {
    expect(errorOf(() => validateConfig(parseJsonc('{"seed": 1e400}'), "x")).message).toContain(
      "(got Infinity)",
    );
  });
});
