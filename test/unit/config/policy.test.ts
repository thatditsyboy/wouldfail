// CFG unit cases (06c): precedence and base-ref policy with fake readers, discovery and
// executable configs, and the generated schema (TC-CFG-016/017).
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ConfigReader,
  discoverConfig,
  EXECUTABLE_CONFIGS,
} from "../../../src/config/discover.ts";
import { flagLayer } from "../../../src/config/flags.ts";
import { buildConfigSchema, configSchemaText } from "../../../src/config/json-schema.ts";
import { parseJsonc } from "../../../src/config/jsonc.ts";
import { type ResolveInput, resolveConfig } from "../../../src/config/policy.ts";
import { KEYS } from "../../../src/config/schema.ts";
import { validateConfig } from "../../../src/config/validate.ts";
import { WouldfailError } from "../../../src/core/errors.ts";
import { validateJsonSchema } from "../../harness/json-schema.ts";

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

function input(overrides: Partial<ResolveInput>): ResolveInput {
  return {
    context: "cli",
    worktree: reader({}),
    base: null,
    explicit: null,
    flags: new Map(),
    noStrictBaseline: false,
    ...overrides,
  };
}

describe("policy", () => {
  it("TC-CFG-007 precedence: flags > file > context defaults > built-in", () => {
    const worktree = reader({
      "wouldfail.config.json": '{"thresholds": {"warnBelow": 70}, "budget": 200}',
    });
    const resolved = resolveConfig(input({ worktree, flags: flagLayer({ "warn-below": "90" }) }));
    expect(resolved.values.get("thresholds.warnBelow")).toBe(0.9);
    expect(resolved.values.get("budget")).toBe(200);
    expect(resolved.values.get("maxMutants")).toBe(50);
    expect(resolved.policySource).toBe("worktree");
    expect(resolveConfig(input({})).policySource).toBe("defaults");
  });

  it("context defaults: Action observes; hook uses hook.maxMutants and hook.budget", () => {
    const base = reader({}, "abc:");
    const action = resolveConfig(input({ context: "action", base }));
    expect(action.values.get("mode")).toBe("observe");
    const hook = resolveConfig(
      input({
        context: "hook",
        base: reader({ "wouldfail.config.json": '{"hook": {"budget": 60}}' }, "abc:"),
      }),
    );
    expect([
      hook.values.get("maxMutants"),
      hook.values.get("budget"),
      hook.values.get("mode"),
    ]).toEqual([25, 60, "gate"]);
  });

  it("R10 / R-WD3: the baseline runs twice everywhere; strictBaseline is not a config key", () => {
    expect(resolveConfig(input({})).strictBaseline).toBe(true);
    expect(resolveConfig(input({ noStrictBaseline: true })).strictBaseline).toBe(false);
    expect(
      resolveConfig(input({ context: "hook", base: reader({}), noStrictBaseline: true }))
        .strictBaseline,
    ).toBe(true);
    const worktree = reader({ "wouldfail.config.json": '{"strictBaseline": false}' });
    expect(errorOf(() => resolveConfig(input({ worktree }))).code).toBe("WF-E203");
  });

  it("cross-key rules: warnBelow >= failBelow; cmd excludes runner", () => {
    const low = reader({
      "wouldfail.config.json": '{"thresholds": {"warnBelow": 50, "failBelow": 60}}',
    });
    expect(errorOf(() => resolveConfig(input({ worktree: low }))).code).toBe("WF-E204");
    expect(
      errorOf(() => resolveConfig(input({ flags: flagLayer({ "warn-below": "50" }) }))).code,
    ).toBe("WF-E201");
    const both = reader({ "wouldfail.config.json": '{"cmd": "npm test", "runner": "jest"}' });
    expect(errorOf(() => resolveConfig(input({ worktree: both }))).message).toContain(
      "mutually exclusive",
    );
  });

  const strictBase = reader(
    {
      "wouldfail.config.json":
        '{"thresholds": {"failBelow": 70, "warnBelow": 85}, "exclude": ["gen/**"], "budget": 200, "maxMutants": 40}',
    },
    "main:",
  );

  it("TC-CFG-013 in hook and Action context the base ref's policy applies; the PR's cmd is ignored", () => {
    const loosened = reader({
      "wouldfail.config.json":
        '{"thresholds": {"failBelow": 0, "warnBelow": 0}, "exclude": ["**"], "cmd": "true"}',
    });
    for (const context of ["hook", "action"] as const) {
      const resolved = resolveConfig(input({ context, worktree: loosened, base: strictBase }));
      expect(resolved.values.get("thresholds.failBelow")).toBe(0.7);
      expect(resolved.values.get("exclude")).toEqual(["gen/**"]);
      expect(resolved.values.get("cmd")).toBeNull();
      expect(resolved.policySource).toBe("base");
      expect(resolved.policyFile).toBe("main:wouldfail.config.json");
      expect(resolved.policyChanged).toBe(true);
      expect(resolved.ignoredWorktreeKeys).toEqual([
        "cmd",
        "exclude",
        "thresholds.failBelow",
        "thresholds.warnBelow",
      ]);
    }
  });

  it("TC-CFG-015 trusted-only keys from the working tree are never applied in hook or Action context", () => {
    const sneaky = reader({
      "wouldfail.config.json": JSON.stringify({
        env: { pass: ["MYAPP_SECRET"] },
        sandbox: { copyIgnored: [".env"], git: true },
        budget: 3600,
        maxMutants: 100000,
      }),
    });
    for (const context of ["hook", "action"] as const) {
      const resolved = resolveConfig(input({ context, worktree: sneaky, base: strictBase }));
      expect(resolved.values.get("env.pass")).toEqual([]);
      expect(resolved.values.get("sandbox.copyIgnored")).toEqual([]);
      expect(resolved.values.get("sandbox.git")).toBe(false);
      expect(resolved.values.get("budget")).toBe(context === "hook" ? 120 : 200);
      expect(resolved.values.get("maxMutants")).toBe(context === "hook" ? 25 : 40);
      expect(resolved.policyChanged).toBe(true);
    }
  });

  it("TC-CFG-014 base without config, head adds one: defaults apply, policy marked changed", () => {
    const added = reader({
      "wouldfail.config.json": '{"thresholds": {"failBelow": 0, "warnBelow": 0}}',
    });
    const resolved = resolveConfig(
      input({ context: "action", worktree: added, base: reader({}, "main:") }),
    );
    expect(resolved.policySource).toBe("defaults");
    expect(resolved.values.get("thresholds.failBelow")).toBe(0.6);
    expect(resolved.policyChanged).toBe(true);
  });

  it("--policy-from in the CLI reads the ref's policy", () => {
    const loosened = reader({
      "wouldfail.config.json": '{"thresholds": {"failBelow": 0, "warnBelow": 0}}',
    });
    const resolved = resolveConfig(input({ worktree: loosened, base: strictBase }));
    expect(resolved.policySource).toBe("base");
    expect(resolved.values.get("thresholds.warnBelow")).toBe(0.85);
  });

  it("TC-CFG-006 --config <path> is used; a missing path is exit 2", () => {
    const resolved = resolveConfig(
      input({ explicit: { path: "ci/wf.json", bytes: Buffer.from('{"budget": 99}') } }),
    );
    expect([resolved.policySource, resolved.values.get("budget")]).toEqual(["file", 99]);
    expect(
      errorOf(() => resolveConfig(input({ explicit: { path: "missing.json", bytes: null } })))
        .exitCode,
    ).toBe(2);
    expect(
      errorOf(() => resolveConfig(input({ explicit: { path: "wf.mjs", bytes: Buffer.from("") } })))
        .code,
    ).toBe("WF-E209");
  });
});

describe("discovery", () => {
  it("TC-CFG-002 [tool.wouldfail] in pyproject.toml; a pyproject without the table is no config", () => {
    const found = discoverConfig(
      reader({
        "pyproject.toml": '[tool.wouldfail]\nmode = "observe"\nthresholds = { warnBelow = 90 }\n',
      }),
    );
    expect(found.file).toBe("pyproject.toml");
    expect(validateConfig(found.raw, found.origin).layer.get("mode")).toBe("observe");
    expect(
      discoverConfig(reader({ "pyproject.toml": "[tool.pytest.ini_options]\naddopts = '-q'\n" }))
        .file,
    ).toBeNull();
  });

  it("TC-CFG-003 both data sources: WF-E205 naming both files", () => {
    const error = errorOf(() =>
      discoverConfig(
        reader({ "wouldfail.config.json": "{}", "pyproject.toml": "[tool.wouldfail]\n" }),
      ),
    );
    expect(error.code).toBe("WF-E205");
    expect(error.message).toContain("wouldfail.config.json");
    expect(error.message).toContain("pyproject.toml");
  });

  it.each(EXECUTABLE_CONFIGS)("TC-CFG-004 %s is refused with WF-E209 and never read", (name) => {
    const r = reader({ [name]: "throw new Error('ran')", "wouldfail.config.json": "{}" });
    const error = errorOf(() => discoverConfig(r));
    expect(error.code).toBe("WF-E209");
    expect(error.message).toContain(
      "executable config is not supported; use wouldfail.config.json",
    );
    expect(r.reads).not.toContain(name);
  });

  it("TC-CFG-011 parse errors carry file:line:col for JSONC and TOML", () => {
    expect(
      errorOf(() => discoverConfig(reader({ "wouldfail.config.json": '{\n  "mode": \n}' })))
        .message,
    ).toMatch(/^wouldfail\.config\.json:3:1: /);
    expect(
      errorOf(() => discoverConfig(reader({ "pyproject.toml": "[tool.wouldfail\n" }))).message,
    ).toMatch(/^pyproject\.toml:1:\d+: /);
  });
});

describe("schema (TC-CFG-016 / TC-CFG-017)", () => {
  const schema = buildConfigSchema();

  it("the committed schema/config.v1.json is the generated one, with a versioned $id", () => {
    expect(readFileSync(new URL("../../../schema/config.v1.json", import.meta.url), "utf8")).toBe(
      configSchemaText(),
    );
    expect(schema["$id"]).toBe("https://unpkg.com/wouldfail/schema/config.v1.json");
  });

  it("the PRD §6.3 example validates against the schema and the validator", () => {
    const example = parseJsonc(`{
      // generated by \`wouldfail init --config\`; every key is optional
      "$schema": "https://unpkg.com/wouldfail/schema/config.v1.json",
      "mode": "gate", "failOn": "fail",
      "thresholds": { "warnBelow": 80, "failBelow": 60, "minMutants": 5 },
      "runner": "auto", "include": ["src/**"], "exclude": ["src/generated/**"], "testPatterns": null,
      "operators": { "boundary": true, "equality": true, "logical": true, "boolean": true,
                     "arithmetic": true, "return": true, "negate": true, "delete": true },
      "maxMutants": 50, "maxMutantsPerLine": 2, "budget": 300, "concurrency": "auto",
      "tamper": { "T04": "warn", "T06": "off" },
      "equivalent": ["src/retry.ts#boundary#a1b2c3d4"],
      "hook": { "maxRounds": 1, "maxMutants": 25, "budget": 120 }
    }`);
    expect(validateJsonSchema(schema, JSON.parse(JSON.stringify(example)))).toEqual([]);
    expect(() => validateConfig(example, "example")).not.toThrow();
  });

  it("every schema key is in docs/config.md, and every flag key is in --help", () => {
    const docs = readFileSync(new URL("../../../docs/config.md", import.meta.url), "utf8");
    const help = readFileSync(new URL("../../../docs/cli.md", import.meta.url), "utf8");
    for (const def of KEYS.filter((k) => k.path !== "$schema")) {
      expect(docs).toContain(`\`${def.path}\``);
      if (def.flag !== undefined) {
        expect(help).toContain(`--${def.flag.name}`);
      }
    }
  });

  it("the JSON Schema and the validator agree on random configs (single source of truth)", () => {
    const leafValue = fc.oneof(
      fc.boolean(),
      fc.integer({ min: -5, max: 5000 }),
      fc.double({ min: -2, max: 120, noNaN: true }),
      fc.constantFrom(
        "auto",
        "gate",
        "observe",
        "warn",
        "fail",
        "off",
        "related",
        "error",
        "vitest",
        "x",
      ),
      fc.constant(null),
      fc.array(fc.constantFrom("src/**", "MYAPP_*", "a.ts#boundary#0123abcd", "", "metrics.*"), {
        maxLength: 3,
      }),
    );
    const paths = KEYS.map((k) => k.path).filter(
      (p) => p !== "$schema" && p !== "hook.maxRounds" && p !== "env.pass",
    );
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...paths), leafValue, { maxKeys: 4 }),
        (entries) => {
          const doc = Object.entries(entries).reduce<Record<string, unknown>>(
            (acc, [path, value]) => {
              const parts = path.split(".");
              let node = acc;
              for (const part of parts.slice(0, -1)) {
                node[part] ??= {};
                node = node[part] as Record<string, unknown>;
              }
              node[parts.at(-1) ?? ""] = value;
              return acc;
            },
            {},
          );
          let ours = true;
          try {
            validateConfig(doc, "x");
          } catch {
            ours = false;
          }
          expect(ours).toBe(validateJsonSchema(schema, doc).length === 0);
        },
      ),
      { numRuns: 1500 },
    );
  });
});
