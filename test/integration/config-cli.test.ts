// CFG E2E-shaped cases on fixture repos (06c), and the ERR catalogue triggers reachable in
// Phase 1 (TC-ERR-001, TC-ERR-005). Codes whose triggers need later phases (runners, sandboxes,
// the Action, the hook) are shape-tested for every code in test/unit/core/errors.test.ts.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { flagLayer } from "../../src/config/flags.ts";
import { errorBlocks, FR103_BLOCK } from "../harness/diagnostics.ts";
import { expectNoRunner } from "../harness/doctor.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { gitNoDefaultBranch, gitRangeBasic, numbered } from "../harness/git-fixtures.ts";
import { type CliRun, runInProcess } from "../harness/run-cli.ts";
import { paths, repoEnv, scopeOf } from "../harness/scope.ts";

const repos: FixtureRepo[] = [];
function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

const withConfig = (files: Record<string, string>): FixtureSpec => ({
  base: { "src/a.ts": numbered(3), ...files },
  head: { "src/a.ts": numbered(3, (i) => (i === 2 ? "export const v2 = 0;" : undefined)) },
});

/** TC-ERR-005 / Q19: an exit-2/3 path prints exactly one what line and one fix line. */
function expectOneWhatOneFix(result: CliRun): void {
  expect([2, 3]).toContain(result.code);
  const errors = result.stderr.match(/^wouldfail: error /gm) ?? [];
  const fixes = result.stderr.match(/^ {2}fix: {2}/gm) ?? [];
  const advisories = result.stderr.match(/^wouldfail: (warning|notice) /gm) ?? [];
  expect(errors).toHaveLength(1);
  expect(fixes).toHaveLength(1 + advisories.length);
  expect(result.stderr).toMatch(FR103_BLOCK);
  expect(result.stderr).not.toMatch(/^\s+at /m);
  expect(result.stderr).not.toContain("Traceback");
  expect(Number(errorBlocks(result.stderr)[0]?.code.charAt(4))).toBe(result.code);
}

const cli = (r: FixtureRepo, argv: string[]) => runInProcess(argv, r.dir, repoEnv(r));

describe("config discovery and precedence", () => {
  it("TC-CFG-001 JSONC config with comments and trailing commas is read; policySource worktree", () => {
    const r = repo(
      withConfig({
        "wouldfail.config.json":
          '{\n  // gate on\n  "mode": "observe",\n  "thresholds": { "warnBelow": 90, },\n}\n',
      }),
    );
    const run = scopeOf(r, { range: "main...feature" });
    expect(run.config.policySource).toBe("worktree");
    expect(run.config.values.get("mode")).toBe("observe");
    expect(run.config.values.get("thresholds.warnBelow")).toBe(0.9);
  });

  it("TC-CFG-002 [tool.wouldfail] in pyproject.toml is read", () => {
    const r = repo(
      withConfig({
        "pyproject.toml":
          '[project]\nname = "x"\n\n[tool.wouldfail]\nmode = "observe"\nexclude = ["src/legacy/**"]\n',
      }),
    );
    const run = scopeOf(r, { range: "main...feature" });
    expect(run.config.policySource).toBe("worktree");
    expect(run.config.values.get("exclude")).toEqual(["src/legacy/**"]);
  });

  it("TC-CFG-021 a pyproject without the table means defaults", () => {
    const r = repo(withConfig({ "pyproject.toml": "[tool.pytest.ini_options]\naddopts = '-q'\n" }));
    expect(scopeOf(r, { range: "main...feature" }).config.policySource).toBe("defaults");
  });

  it("TC-CFG-022 only the root is searched", () => {
    const r = repo(withConfig({ "packages/x/wouldfail.config.json": '{"mode": "observe"}\n' }));
    const run = scopeOf(r, { range: "main...feature" });
    expect([run.config.policySource, run.config.values.get("mode")]).toEqual(["defaults", "gate"]);
  });

  it("TC-CFG-003 both data sources: exit 2 naming both files", () => {
    const r = repo(
      withConfig({
        "wouldfail.config.json": "{}\n",
        "pyproject.toml": "[tool.wouldfail]\nmode = 'gate'\n",
      }),
    );
    const result = cli(r, ["doctor"]);
    expectOneWhatOneFix(result);
    expect(errorBlocks(result.stderr)[0]?.code).toBe("WF-E205");
    expect(result.stderr).toContain("wouldfail.config.json");
    expect(result.stderr).toContain("pyproject.toml");
  });

  it.each(["mjs", "js", "cjs", "ts"])(
    "TC-CFG-004 / TC-CFG-005 wouldfail.config.%s is refused and never run",
    (ext) => {
      const markerDir = mkdtempSync(join(tmpdir(), "wf-marker-"));
      const marker = join(markerDir, `ran-${ext}`);
      const body = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); module.exports = {};\n`;
      try {
        const r = repo(
          withConfig({ [`wouldfail.config.${ext}`]: body, "wouldfail.config.json": "{}\n" }),
        );
        for (const argv of [[], ["doctor"]]) {
          const result = cli(r, argv);
          expectOneWhatOneFix(result);
          expect(result.code).toBe(2);
          expect(result.stderr).toContain(
            "executable config is not supported; use wouldfail.config.json",
          );
        }
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(markerDir, { recursive: true, force: true });
      }
    },
  );

  it("TC-CFG-007 a flag beats the file: --warn-below 90 over warnBelow 70", () => {
    const r = repo(withConfig({ "wouldfail.config.json": '{"thresholds": {"warnBelow": 70}}\n' }));
    const run = scopeOf(r, { range: "main...feature", flags: flagLayer({ "warn-below": "90" }) });
    expect(run.config.values.get("thresholds.warnBelow")).toBe(0.9);
  });

  it("TC-CFG-006 --config <path> is used; a missing file exits 2", () => {
    const r = repo(withConfig({ "ci/wouldfail.json": '{"mode": "observe"}\n' }));
    const run = scopeOf(r, { range: "main...feature", configPath: "ci/wouldfail.json" });
    expect([run.config.policySource, run.config.values.get("mode")]).toEqual(["file", "observe"]);
    expectOneWhatOneFix(cli(r, ["doctor", "--config", "ci/missing.json"]));
  });

  it("TC-CFG-012 --policy-from <ref> reads the ref's thresholds", () => {
    const r = repo({
      base: {
        "src/a.ts": numbered(3),
        "wouldfail.config.json": '{"thresholds": {"failBelow": 70, "warnBelow": 85}}\n',
      },
      head: {
        "src/a.ts": numbered(3, (i) => (i === 1 ? "export const v1 = 0;" : undefined)),
        "wouldfail.config.json": '{"thresholds": {"failBelow": 0, "warnBelow": 0}}\n',
      },
    });
    const run = scopeOf(r, { policyFrom: "main" });
    expect(run.config.policySource).toBe("base");
    expect(run.config.values.get("thresholds.failBelow")).toBe(0.7);
    expectOneWhatOneFix(cli(r, ["doctor", "--policy-from", "x;y"]));
  });
});

describe("base-ref policy (SEC-61)", () => {
  const spec: FixtureSpec = {
    base: {
      "src/a.ts": numbered(3),
      "wouldfail.config.json":
        '{"thresholds": {"failBelow": 60, "warnBelow": 80}, "budget": 200}\n',
    },
    head: {
      "src/a.ts": numbered(3, (i) => (i === 3 ? "export const v3 = 0;" : undefined)),
      "wouldfail.config.json": JSON.stringify({
        thresholds: { failBelow: 0, warnBelow: 0 },
        exclude: ["**"],
        cmd: "true",
        env: { pass: ["MYAPP_TOKEN_X"] },
        sandbox: { copyIgnored: [".env"], git: true },
        budget: 3600,
      }),
    },
  };

  it.each(["hook", "action"] as const)(
    "TC-CFG-013 / TC-CFG-015 in %s context the PR cannot loosen its own policy",
    (context) => {
      const r = repo(spec);
      const run = scopeOf(r, { context, range: "main...feature" });
      expect(run.config.policySource).toBe("base");
      expect(run.config.values.get("thresholds.failBelow")).toBe(0.6);
      expect(run.config.values.get("exclude")).toEqual([]);
      expect(run.config.values.get("cmd")).toBeNull();
      expect(run.config.values.get("env.pass")).toEqual([]);
      expect(run.config.values.get("sandbox.copyIgnored")).toEqual([]);
      expect(run.config.values.get("sandbox.git")).toBe(false);
      expect(run.config.values.get("budget")).toBe(context === "hook" ? 120 : 200);
      expect(run.config.policyChanged).toBe(true);
      // `exclude: ["**"]` from the PR did not empty the scope.
      expect(paths(run)).toContain("src/a.ts");
    },
  );

  it("the same change in the local CLI uses the working tree (the user's own call)", () => {
    const r = repo(spec);
    const run = scopeOf(r, { range: "main...feature" });
    expect(run.config.values.get("thresholds.failBelow")).toBe(0);
    expect(run.config.policySource).toBe("worktree");
  });
});

describe("TC-CFG-019 hook.maxRounds clamp and floor", () => {
  it("10 is clamped to 3 with WF-W101 and the run goes on", () => {
    const r = repo(withConfig({ "wouldfail.config.json": '{"hook": {"maxRounds": 10}}\n' }));
    const result = cli(r, ["doctor", "main...feature"]);
    expectNoRunner(result);
    expect(result.stderr).toContain("wouldfail: warning WF-W101: hook.maxRounds clamped to 3");
    expect(result.stderr).toMatch(FR103_BLOCK);
    expect(scopeOf(r, { range: "main...feature" }).config.values.get("hook.maxRounds")).toBe(3);
  });

  it("3 gives no warning", () => {
    const r = repo(withConfig({ "wouldfail.config.json": '{"hook": {"maxRounds": 3}}\n' }));
    expect(cli(r, ["doctor", "main...feature"]).stderr).not.toContain("WF-W101");
  });

  it.each([0, -1])(
    "%i exits 2 with WF-E204 (CLI), and the hook command still exits 0",
    (rounds) => {
      const r = repo(
        withConfig({ "wouldfail.config.json": `{"hook": {"maxRounds": ${rounds}}}\n` }),
      );
      const result = cli(r, ["main...feature"]);
      expectOneWhatOneFix(result);
      expect(errorBlocks(result.stderr)[0]?.code).toBe("WF-E204");
      expect(cli(r, ["--context", "hook", "doctor", "main...feature"]).code).toBe(2);
      expect(cli(r, ["hook", "claude"]).code).toBe(0);
    },
  );
});

describe("TC-ERR-001 / TC-ERR-005 triggers reachable in Phase 1", () => {
  const triggers: ReadonlyArray<readonly [string, FixtureSpec | null, string[], number]> = [
    ["WF-E201", withConfig({}), ["--fail-bellow", "5"], 2],
    ["WF-E201", withConfig({}), ["doctor", "--budget", "9"], 2],
    ["WF-E202", withConfig({}), ["main....HEAD"], 2],
    ["WF-E203", withConfig({ "wouldfail.config.json": '{"treshold": 80}\n' }), [], 2],
    ["WF-E203", withConfig({ "wouldfail.config.json": '{"extends": "https://x"}\n' }), [], 2],
    ["WF-E204", withConfig({ "wouldfail.config.json": '{"budget": "lots"}\n' }), ["doctor"], 2],
    [
      "WF-E204",
      withConfig({ "wouldfail.config.json": '{"env": {"pass": ["GITHUB_TOKEN"]}}\n' }),
      [],
      2,
    ],
    [
      "WF-E205",
      withConfig({ "wouldfail.config.json": "{}\n", "pyproject.toml": "[tool.wouldfail]\n" }),
      [],
      2,
    ],
    ["WF-E206", withConfig({ "wouldfail.config.json": '{"mode": }\n' }), [], 2],
    ["WF-E206", withConfig({ "wouldfail.config.json": '{"failBelow": process.env.X}\n' }), [], 2],
    ["WF-E208", gitNoDefaultBranch, [], 2],
    ["WF-E209", withConfig({ "wouldfail.config.mjs": "export default {};\n" }), [], 2],
    ["WF-E301", null, [], 3],
    ["WF-E302", gitRangeBasic, ["main...nope"], 3],
    [
      "WF-E311",
      {
        base: { "a.ts": "a\n" },
        setup:
          "git switch -q --orphan other && git rm -rqf --ignore-unmatch . && printf 'b\\n' > b.ts && git add b.ts && git commit -q -m other",
      },
      ["main...other"],
      3,
    ],
  ];

  it.each(triggers.map((t, i) => [`${t[0]} #${i}`, ...t] as const))(
    "%s",
    (_label, code, spec, argv, exit) => {
      let result: CliRun;
      if (spec === null) {
        const dir = mkdtempSync(join(tmpdir(), "wf-err-"));
        try {
          result = runInProcess(argv, dir, { PATH: process.env["PATH"], HOME: dir });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      } else {
        result = cli(repo(spec), argv);
      }
      expect(result.code).toBe(exit);
      expectOneWhatOneFix(result);
      expect(errorBlocks(result.stderr)[0]?.code).toBe(code);
      expect(result.stderr).toContain(`docs/errors.md#${code.toLowerCase()}`);
    },
  );
});

describe("phase 1 review m5", () => {
  it("an absolute --config path is shown relative to the cwd, in doctor and in errors", () => {
    const r = repo(
      withConfig({ "ci/bad.json": '{"mode": }\n', "ci/ok.json": '{"mode": "observe"}\n' }),
    );
    const ok = cli(r, ["doctor", "main...feature", "--config", join(r.dir, "ci/ok.json")]);
    expectNoRunner(ok);
    expect(ok.stdout).toContain("ci/ok.json");
    const bad = cli(r, ["doctor", "--config", join(r.dir, "ci/bad.json")]);
    expect(bad.code).toBe(2);
    expect(`${ok.stdout}${bad.stderr}`).not.toContain(r.dir);
  });
});
