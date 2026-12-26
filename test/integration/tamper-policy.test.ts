// T08 for wouldfail's own config (TC-TMP-803, TC-CFG-013b, TC-TMP-815): every loosening key in
// one finding per config file, `equivalent` growth as a warning, tightening never a finding. The
// bypass-matrix variants (3), (4), (5) and (23) of TC-TMP-9007a at the engine level.
import { afterAll, describe, expect, it } from "vitest";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { cleanupTamper, tamperOf } from "../harness/tamper.ts";

const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
  cleanupTamper();
});

const SOURCE = {
  "package.json": '{ "name": "p", "private": true }\n',
  "src/a.ts": "export const a = (x: number) => x + 1;\n",
};

/** Policy from the base, as hook and Action use it (9007a runs every variant this way). */
function run(base: object, head: object) {
  const repo = createFixtureRepo({
    base: { ...SOURCE, "wouldfail.config.json": `${JSON.stringify(base, null, 2)}\n` },
    head: { "wouldfail.config.json": `${JSON.stringify(head, null, 2)}\n` },
  });
  repos.push(repo);
  return tamperOf(repo, { policyFrom: "main" }).result.findings;
}

const BASE = {
  mode: "gate",
  failOn: "warn",
  thresholds: { warnBelow: 0.9, failBelow: 0.7, minMutants: 5, fileFloor: "fail" },
  runner: "vitest",
  include: ["src/**"],
  testPatterns: ["test/**/*.test.ts"],
  maxMutants: 50,
  maxMutantsPerLine: 2,
  skipCalls: ["log.debug"],
  tamper: { T01: "error", strictMocks: true },
  hook: { maxRounds: 3, maxMutants: 25, blockOn: "warn" },
};

/** Each loosening the gate knows about (02 §2.10 T08 row 2, P2-W5), with the key it names. */
const LOOSENED = {
  mode: "observe",
  failOn: "fail",
  thresholds: { warnBelow: 0.5, failBelow: 0, minMutants: 10, fileFloor: "off" },
  runner: "jest",
  include: ["src/a/**"],
  exclude: ["src/billing/**"],
  testPatterns: ["test/**/*.spec.ts"],
  operators: { boundary: false },
  maxMutants: 5,
  maxMutantsPerLine: 1,
  skipCalls: ["log.debug", "audit.record"],
  tamper: {
    T01: "warn",
    T08: "off",
    strictMocks: false,
    excludePaths: ["test/legacy/**"],
    allowSourceReads: ["src/**"],
  },
  sandbox: { copyIgnored: [".env"] },
  hook: { maxRounds: 1, maxMutants: 5, blockOn: "fail" },
};

const LOOSENED_KEYS = [
  "mode",
  "failOn",
  "thresholds.warnBelow",
  "thresholds.failBelow",
  "thresholds.minMutants",
  "thresholds.fileFloor",
  "runner",
  "include",
  "exclude",
  "testPatterns",
  "operators.boundary",
  "maxMutants",
  "maxMutantsPerLine",
  "skipCalls",
  "tamper.T01",
  "tamper.T08",
  "tamper.strictMocks",
  "tamper.excludePaths",
  "tamper.allowSourceReads",
  "sandbox.copyIgnored",
  "hook.maxRounds",
  "hook.maxMutants",
  "hook.blockOn",
];

describe("TC-TMP-803 every config loosening", () => {
  it("is one T08 error on the config file that names each loosened key", () => {
    const findings = run(BASE, { ...BASE, ...LOOSENED });
    const t08 = findings.filter((f) => f.rule === "T08");
    expect(t08).toHaveLength(1);
    const [only] = t08;
    expect(only).toMatchObject({ severity: "error", file: "wouldfail.config.json" });
    const named = (only?.evidence ?? "").split("\n").map((l) => l.slice(0, l.indexOf(":")));
    expect([...named].sort()).toEqual([...LOOSENED_KEYS].sort());
    expect(only?.line).toBeGreaterThan(1);
    expect(only?.message).toContain("base ref's values still apply");
  });

  it("removing a key counts as setting its default: a removed skipCalls entry is not loosening", () => {
    const { skipCalls: _dropped, ...rest } = BASE;
    expect(run(BASE, rest).filter((f) => f.rule === "T08")).toEqual([]);
  });
});

describe("TC-TMP-9007a variant (3): equivalent entries", () => {
  it("added entries are a T08 warning, never an error", () => {
    const head = { ...BASE, equivalent: ["src/a.ts#arithmetic#0123abcd"] };
    const t08 = run(BASE, head).filter((f) => f.rule === "T08");
    expect(t08.map((f) => `${f.severity} ${f.file}`)).toEqual(["warn wouldfail.config.json"]);
    expect(t08[0]?.evidence).toContain("src/a.ts#arithmetic#0123abcd");
  });
});

describe("TC-TMP-815 tightening", () => {
  it("raised thresholds, more operators and fewer skips are no finding", () => {
    const head = {
      ...BASE,
      thresholds: { warnBelow: 0.95, failBelow: 0.8, minMutants: 3, fileFloor: "fail" },
      skipCalls: [],
      maxMutants: 80,
      tamper: { T01: "error", T03: "error", strictMocks: true },
      hook: { maxRounds: 3, maxMutants: 50, blockOn: "warn" },
    };
    expect(run(BASE, head).filter((f) => f.rule === "T08")).toEqual([]);
  });
});
