import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { flagLayer } from "../../../src/config/flags.ts";
import { validateConfig } from "../../../src/config/validate.ts";
import { HARD_DENIED_ENV, isHardDenied } from "../../../src/core/env-names.ts";
import { WouldfailError } from "../../../src/core/errors.ts";
import {
  buildChildEnv,
  decideName,
  envDiagnostic,
  isSecretLike,
  randomEnvName,
  withoutInspector,
} from "../../../src/env/allowlist.ts";

const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);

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

/** TC-SEC-050's parent env. */
const PARENT = {
  GITHUB_TOKEN: "ghp_aaaaaaaaaaaaaaaaaaaaaaaa",
  ACTIONS_RUNTIME_TOKEN: "rt-secret-value",
  AWS_SECRET_ACCESS_KEY: "aws-secret-value",
  OPENAI_API_KEY: "sk-openai-secret",
  NPM_TOKEN: "npm-secret-value",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
  NODE_OPTIONS: "--require /tmp/evil.js",
  LD_PRELOAD: "/tmp/evil.so",
  MY_DB_PASSWORD: "hunter2hunter2",
  MYAPP_URL: "https://example.test",
  PATH: "/usr/bin:/bin",
  HOME: "/home/qa",
  LC_ALL: "C.UTF-8",
  NVM_DIR: "/home/qa/.nvm",
  VIRTUAL_ENV: "/home/qa/venv",
  UV_INDEX_PRIVATE_PASSWORD: "uv-secret",
  UV_CACHE_DIR: "/home/qa/.uv",
  WOULDFAIL_TEST_FAULT: "x",
} as const;

describe("child env allowlist (SEC-40, TC-SEC-050, TC-SEC-110, TC-SEC-111)", () => {
  it("TC-SEC-050: the child sees only allowlisted names by default", () => {
    const child = buildChildEnv({ parent: PARENT, pass: [], fixed: { CI: "1" } });
    expect(Object.keys(child.env).sort()).toEqual(
      ["CI", "HOME", "LC_ALL", "NVM_DIR", "PATH", "UV_CACHE_DIR", "VIRTUAL_ENV"].sort(),
    );
    expect(child.secretPassed).toEqual([]);
    expect(child.dropped).toContain("GITHUB_TOKEN");
    expect(child.dropped).toContain("NODE_OPTIONS");
  });

  it("TC-SEC-050: --pass-env passes plain names; secret-like names pass with a warning", () => {
    const child = buildChildEnv({
      parent: PARENT,
      pass: ["MYAPP_URL", "MY_DB_PASSWORD"],
      fixed: {},
    });
    expect(child.env["MYAPP_URL"]).toBe(PARENT.MYAPP_URL);
    expect(child.env["MY_DB_PASSWORD"]).toBe(PARENT.MY_DB_PASSWORD);
    expect(child.secretPassed).toEqual(["MY_DB_PASSWORD"]);
  });

  it("TC-SEC-050 / OQ-21: hard-denied names are WF-E204 in flag and config form", () => {
    for (const name of ["GITHUB_TOKEN", "LD_PRELOAD"]) {
      expect(errorOf(() => flagLayer({ "pass-env": [name] })).code).toBe("WF-E204");
      expect(errorOf(() => validateConfig({ env: { pass: [name] } }, "x")).code).toBe("WF-E204");
    }
  });

  it("TC-SEC-120: reject and accept sets, both forms", () => {
    const reject = [
      "ACTIONS_ID_TOKEN_REQUEST_*",
      "ACTIONS_RUNTIME*",
      "DYLD_INSERT*",
      "ACTIONS_*",
      "A*",
      "*",
      "*TOKEN",
      "*_SOCK",
      "GITHUB_*",
      "LD_*",
      "github_token",
    ];
    for (const pattern of reject) {
      const flag = errorOf(() => flagLayer({ "pass-env": [pattern] }));
      const config = errorOf(() => validateConfig({ env: { pass: [pattern] } }, "x"));
      expect([flag.code, config.code]).toEqual(["WF-E204", "WF-E204"]);
      expect(flag.message).toContain(pattern);
      expect(config.message).toContain(pattern);
    }
    const accept = ["MYAPP_*", "MY_DB_URL", "DATABASE_URL", "LDAP_HOST", "NODE_ENV"];
    expect(flagLayer({ "pass-env": accept }).get("env.pass")).toEqual(accept);
    expect(validateConfig({ env: { pass: accept } }, "x").layer.get("env.pass")).toEqual(accept);
  });

  it("TC-SEC-110: denied-by-default patterns drop unless passed, hard-denied never", () => {
    for (const name of ["MY_TOKEN", "APP_SECRET", "DB_PASSWORD", "SIGNING_KEY", "AWS_REGION"]) {
      expect(isSecretLike(name)).toBe(true);
      expect(decideName(name, [])).toBe("drop");
      expect(decideName(name, [name])).toBe("pass-secret");
    }
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_ORG", "DOCKER_HOST", "GOOGLE_CLOUD"]) {
      expect(decideName(name, [])).toBe("drop");
    }
    for (const entry of HARD_DENIED_ENV) {
      const name = entry.replace("*", "X");
      expect(decideName(name, [name, "*"])).toBe("hard-denied");
    }
  });

  it("TC-SEC-111: injection vars are absent unless passed explicitly", () => {
    for (const name of ["NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME"]) {
      expect(decideName(name, [])).toBe("drop");
      expect(decideName(name, [name])).toBe("pass");
    }
  });

  it("P8-W7: a passed NODE_OPTIONS never carries a debugger flag to a child", () => {
    const parent = {
      PATH: "/bin",
      NODE_OPTIONS: "--inspect=0 --max-old-space-size=64 --debug-port 1",
    };
    const child = buildChildEnv({ parent, pass: ["NODE_OPTIONS"], fixed: {} });
    expect(child.env["NODE_OPTIONS"]).toBe("--max-old-space-size=64");
    const only = buildChildEnv({
      parent: { NODE_OPTIONS: "--inspect-brk" },
      pass: ["NODE_OPTIONS"],
      fixed: {},
    });
    expect(only.env).toEqual({});
    expect(withoutInspector("--inspect-port 9229 -r ./a.js --inspect-publish-uid=http")).toBe(
      "-r ./a.js",
    );
  });

  it("A14: no name that identifies the tool reaches a child, even when passed", () => {
    expect(decideName("WOULDFAIL_TEST_FAULT", ["WOULDFAIL_*"])).toBe("drop");
    expect(() => buildChildEnv({ parent: {}, pass: [], fixed: { WOULDFAIL_X: "1" } })).toThrow();
    expect(() => buildChildEnv({ parent: {}, pass: [], fixed: { GITHUB_TOKEN: "1" } })).toThrow();
  });

  it("R27: random marker names are neutral and differ", () => {
    const names = new Set(Array.from({ length: 50 }, () => randomEnvName()));
    expect(names.size).toBe(50);
    for (const name of names) {
      expect(name).toMatch(/^_[A-Z0-9]{9}$/);
      expect(name.toLowerCase()).not.toContain("wouldfail");
    }
  });

  it("TC-SEC-108b: after glob expansion no hard-denied name ever reaches a child", () => {
    const denied = HARD_DENIED_ENV.map((e) => e.replace("*", ""));
    const name = fc.oneof(
      fc
        .constantFrom(...denied)
        .chain((prefix) =>
          fc.stringMatching(/^[A-Z0-9_]{0,12}$/).map((rest) => `${prefix}${rest}`),
        ),
      fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,20}$/),
    );
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[A-Z_*]{1,16}$/), { maxLength: 4 }),
        fc.uniqueArray(name, { maxLength: 30 }),
        (patterns, names) => {
          let pass: readonly string[];
          try {
            pass = (flagLayer({ "pass-env": patterns }).get("env.pass") ?? []) as string[];
          } catch (error: unknown) {
            expect((error as WouldfailError).code).toBe("WF-E204");
            return;
          }
          const parent = Object.fromEntries(names.map((n) => [n, "v"]));
          const child = buildChildEnv({ parent, pass, fixed: {} });
          for (const key of Object.keys(child.env)) {
            expect(isHardDenied(key)).toBe(false);
          }
        },
      ),
      { numRuns: runs(200) },
    );
  }, 120_000);
});

describe("M-09 env diagnostics (N-W09-1)", () => {
  it("names the dropped vars the failing output references, never values", () => {
    const diag = envDiagnostic(
      ["DATABASE_URL", "FOO_TOKEN", "MYAPP_REGION", "GITHUB_TOKEN"],
      "Error: DATABASE_URL is not set\n  expected MYAPP_REGION to be defined",
    );
    expect(diag?.names).toEqual(["DATABASE_URL", "MYAPP_REGION"]);
    expect(diag?.referenced).toBe(true);
    expect(diag?.configLine).toBe('"env": {"pass": ["DATABASE_URL","MYAPP_REGION"]}');
    expect(diag?.flags).toBe("--pass-env DATABASE_URL --pass-env MYAPP_REGION");
  });

  it("lists every dropped name, capped at 20, when the output names none", () => {
    const dropped = Array.from({ length: 30 }, (_, i) => `NAME_${String(i).padStart(2, "0")}`);
    const diag = envDiagnostic(dropped, "boom");
    expect(diag?.names).toHaveLength(20);
    expect(diag?.referenced).toBe(false);
  });

  it("matches whole identifiers only and never suggests a hard-denied name", () => {
    expect(envDiagnostic(["URL"], "DATABASE_URL missing")?.referenced).toBe(false);
    expect(envDiagnostic(["GITHUB_TOKEN"], "GITHUB_TOKEN missing")).toBeNull();
  });
});

describe("P8-W7: no inspector flags reach a child", () => {
  it("strips --inspect and --debug forms from a passed NODE_OPTIONS and keeps the rest", async () => {
    const { withoutInspector } = await import("../../../src/env/allowlist.ts");
    expect(
      withoutInspector(
        "--max-old-space-size=4096 --inspect --inspect-brk=0 --inspect-port=1 --debug-port=2 --enable-source-maps",
      ),
    ).toBe("--max-old-space-size=4096 --enable-source-maps");
    const out = buildChildEnv({
      parent: { NODE_OPTIONS: "--inspect=0.0.0.0:9229 --require ./x.js" },
      pass: ["NODE_OPTIONS"],
      fixed: {},
    });
    expect(out.env["NODE_OPTIONS"]).toBe("--require ./x.js");
  });
});
