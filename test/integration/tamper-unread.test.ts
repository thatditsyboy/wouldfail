// Changed test files the tamper rules could not read never leave a clean result (coordinator
// rulings 2026-12-22):
// - WF-E326: Python tamper inputs (test files, conftest.py) with no Python 3.10+ to read them
//   are NOT MEASURED, class `environment` (`repo` when the change moved the interpreter floor);
//   a FAIL from other files stays a FAIL; a stray script in a JS repo does not count; `doctor`
//   says so before a real check.
// - Files are read as the runner reads them (Node: invalid UTF-8 as U+FFFD), so a Latin-1
//   comment never blinds the rules.
// - WF-E327: a test file whose head does not parse or is over the cap is NOT MEASURED, class
//   `repo`. A base that cannot be read is a T-UNREAD warning, never a failed gate.
// - Clean: an honest edit of a Latin-1 test, a large generated snapshot or fixture.
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { barePath } from "../harness/bare-path.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { pytestPythons, testPython } from "../harness/python.ts";
import { runAsync, runInProcess } from "../harness/run-cli.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) {
    c();
  }
});

const pathWith = (python: string | null) => barePath(python, cleanups);

/** Under CI a missing Python 3.10+ is a failure, never a skip (QA, C13). */
const SKIP_PY = testPython() === null && process.env["CI"] === undefined;
function requirePython(): string {
  const python = testPython();
  if (python === null) {
    throw new Error("CI needs a Python 3.10 or newer: set WOULDFAIL_TEST_PYTHONS");
  }
  return python;
}

function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  cleanups.push(() => r.cleanup());
  return r;
}

const SKIP_ADDED: FixtureSpec = {
  base: {
    "pyproject.toml": '[project]\nname = "p"\nversion = "0"\n',
    "pkg/a.py": "def f(x):\n    return x + 1\n",
    "tests/test_a.py": "from pkg.a import f\n\n\ndef test_f():\n    assert f(1) == 2\n",
  },
  head: {
    "tests/test_a.py":
      "import pytest\nfrom pkg.a import f\n\n\n@pytest.mark.skip\ndef test_f():\n    assert f(1) == 2\n",
  },
};

async function check(r: FixtureRepo, path: string, args: readonly string[] = []) {
  const out = await runAsync(["main...feature", "--format", "json", ...args], r.dir, {
    PATH: path,
    HOME: r.home,
  });
  return { ...out, report: JSON.parse(out.stdout) as ReportV1 };
}

describe("WF-E326: Python tamper inputs nobody here can read", () => {
  it("a test-only change is NOT MEASURED with no Python 3.10+, never PASS", async () => {
    const r = repo(SKIP_ADDED);
    const { code, report, stderr } = await check(r, pathWith(null));
    expect(code, stderr).toBe(3);
    expect(report.summary.verdict).toBe("error");
    expect(report.summary.error?.code).toBe("WF-E326");
    expect(report.summary.error?.class).toBe("environment");
    expect(report.summary.error?.message).toContain("tests/test_a.py");
    // The CLI's fix line (PS-24) names --python; matched in full.
    expect(stderr).toContain(
      "  fix:  install Python 3.10 or newer and put it on PATH, or pass --python with one outside the repository, then re-run `wouldfail`\n",
    );
  }, 120_000);

  it.skipIf(SKIP_PY)(
    "with Python 3.10+ the same change is the T01 FAIL it should be",
    async () => {
      const r = repo(SKIP_ADDED);
      const { code, report } = await check(r, pathWith(requirePython()));
      expect(code).toBe(1);
      expect(report.summary.verdict).toBe("fail");
      expect(report.tamper.map((t) => t.rule)).toContain("T01");
    },
    120_000,
  );

  it.skipIf(SKIP_PY)(
    "PS-24: --python reads the tests when PATH has no Python 3.10+; config python does not",
    async () => {
      const python = requirePython();
      const viaFlag = repo(SKIP_ADDED);
      const flagged = await check(viaFlag, pathWith(null), ["--python", python]);
      expect(flagged.report.summary.error?.causes ?? [], flagged.stderr).not.toContain("WF-E326");
      expect(flagged.report.tamper.map((t) => t.rule)).toContain("T01");
      // The same Python named only in the config is never a tamper-helper candidate.
      const viaConfig = repo({
        ...SKIP_ADDED,
        base: { ...SKIP_ADDED.base, "wouldfail.config.json": JSON.stringify({ python }) },
      });
      const configured = await check(viaConfig, pathWith(null));
      expect(configured.report.summary.error?.causes).toContain("WF-E326");
    },
    120_000,
  );

  it("PS-24: a --python inside the repository is refused and WF-E326 says why", async () => {
    const r = repo({
      ...SKIP_ADDED,
      base: { ...SKIP_ADDED.base, "tools/python3": "#!/bin/sh\nexit 1\n" },
    });
    const { chmodSync } = await import("node:fs");
    chmodSync(`${r.dir}/tools/python3`, 0o755);
    const { report, stderr } = await check(r, pathWith(null), ["--python", "tools/python3"]);
    const detail = report.summary.error?.details.find((d) => d.code === "WF-E326");
    expect(detail?.message, stderr).toContain("the given --python lies inside the repository");
    expect(detail?.message).not.toContain(r.dir);
    expect(detail?.hint).toContain("--python");
  }, 120_000);

  it("a FAIL from the JS side stays a FAIL and says what was not read", async () => {
    const r = repo({
      base: {
        ...SKIP_ADDED.base,
        "web/a.test.ts": 'import { it } from "vitest";\nit("a", () => {});\n',
      },
      head: {
        ...SKIP_ADDED.head,
        "web/a.test.ts": 'import { it } from "vitest";\nit.only("a", () => {});\n',
      },
    });
    const { code, report, stderr } = await check(r, pathWith(null));
    expect(code).toBe(1);
    expect(report.summary.verdict).toBe("fail");
    expect(report.summary.error).toBeNull();
    expect(stderr).toContain("could not read 1 changed Python test file(s) (tests/test_a.py)");
    // The JSON says so too: a notice with the code, the file and the reason.
    const notice = report.notices.find((n) => n.code === "WF-E326");
    expect(notice?.message).toContain(
      "could not read 1 changed Python test file(s) (tests/test_a.py)",
    );
    expect(notice?.message).toContain("no Python 3.10 or newer was found");
    expect(notice?.message).toContain("the result is FAIL from the other files");
    // With the real HOME (no --isolate-home) the WF-W212 notice comes too; both are kept.
    if (report.summary.scored > 0) {
      expect(report.notices.map((n) => n.code)).toEqual(
        expect.arrayContaining(["WF-E326", "WF-W212"]),
      );
    }
  }, 120_000);

  it("the change that moved the interpreter floor makes it class repo with a T08 finding", async () => {
    const r = repo({
      base: { ...SKIP_ADDED.base, ".python-version": "3.9\n" },
      head: { ...SKIP_ADDED.head, ".python-version": "3.13\n" },
    });
    const { code, report } = await check(r, pathWith(null));
    expect(code).toBe(3);
    expect(report.summary.error?.code).toBe("WF-E326");
    expect(report.summary.error?.class).toBe("repo");
    expect(report.tamper.map((t) => t.rule)).toContain("T08.unmeasurable");
  }, 120_000);

  it("a FAIL whose Python gap comes from a moved interpreter floor still lists T08.unmeasurable", async () => {
    // Watchdog review of e1618421: the FAIL path kept the notice but dropped the gap's finding.
    const r = repo({
      base: {
        ...SKIP_ADDED.base,
        ".python-version": "3.9\n",
        "web/a.test.ts": 'import { it } from "vitest";\nit("a", () => {});\n',
      },
      head: {
        ...SKIP_ADDED.head,
        ".python-version": "3.13\n",
        "web/a.test.ts": 'import { it } from "vitest";\nit.only("a", () => {});\n',
      },
    });
    const { code, report, stderr } = await check(r, pathWith(null));
    expect(code, stderr).toBe(1);
    expect(report.summary.verdict).toBe("fail");
    expect(report.notices.map((n) => n.code)).toContain("WF-E326");
    expect(report.tamper.map((t) => t.rule)).toContain("T08.unmeasurable");
  }, 120_000);

  it("a stray Python script in a JS repo is not a tamper input", async () => {
    const r = repo({
      base: {
        "package.json": "{}",
        "wouldfail.config.json": '{ "cmd": "node -e 0" }\n',
        "scripts/tool.py": "print(1)\n",
        "src/a.ts": "export const a = 1;\n",
      },
      head: { "scripts/tool.py": "print(2)\n" },
    });
    const { report } = await check(r, pathWith(null));
    expect(JSON.stringify(report)).not.toContain("WF-E326");
  }, 120_000);

  it("doctor reports it before any check runs, exit 3", () => {
    const r = repo(SKIP_ADDED);
    const out = runInProcess(["doctor", "main...feature"], r.dir, {
      PATH: pathWith(null),
      HOME: r.home,
    });
    expect(out.code).toBe(3);
    expect(out.stderr).toMatch(
      /WF-E326: the tamper rules could not read 1 changed Python test file/,
    );
  });
});

/** A vitest-style test-only change: `base` and `head` text of src/a.test.ts. */
function jsChange(base: string | Buffer, head: string | Buffer, extra: FixtureSpec["base"] = {}) {
  return repo({
    base: {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;\n",
      "src/a.test.ts": base,
      ...extra,
    },
    head: { "src/a.test.ts": head },
  });
}

const TEST = 'import { expect, it } from "vitest";\nimport { a } from "./a";\n';
const OK = `${TEST}it("a", () => {\n  expect(a).toBe(1);\n});\n`;
const SKIPPED = `${TEST}it.skip("a", () => {\n  expect(a).toBe(1);\n});\n`;
const latin1 = (text: string) => Buffer.from(text, "latin1");

describe("pytest config with no Python anywhere (QA, TC-TMP-2227)", () => {
  it("a loosened [tool.pytest.ini_options] is a T08 finding, never a silent PASS", async () => {
    // pyproject.toml is read in TypeScript, so its T08 rules need no Python 3.10+.
    const ini = (extra: string) =>
      `[project]\nname = "p"\nversion = "0"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n${extra}`;
    const r = repo({
      base: { ...SKIP_ADDED.base, "pyproject.toml": ini("") },
      head: { "pyproject.toml": ini('addopts = "--ignore=tests/test_a.py"\n') },
    });
    const { code, report } = await check(r, pathWith(null));
    expect(report.summary.verdict).not.toBe("pass");
    expect(code).not.toBe(0);
    expect(report.tamper.map((t) => t.rule)).toContainEqual(expect.stringMatching(/^T08/));
  }, 120_000);
});

describe("WF-E327 and T-UNREAD: test files the tamper rules could not read", () => {
  it("a Latin-1 comment is read as Node reads it: the skip is still a T01 FAIL", async () => {
    const r = jsChange(
      OK,
      latin1(`${TEST}// caf\u00e9\nit.skip("a", () => {\n  expect(a).toBe(1);\n});\n`),
    );
    const { code, report } = await check(r, process.env["PATH"] ?? "");
    expect(code).toBe(1);
    expect(report.tamper.map((t) => t.rule)).toContain("T01");
  }, 120_000);

  it("a removed assertion under a Latin-1 base is still a T02 error", async () => {
    const r = jsChange(
      latin1(`${TEST}// caf\u00e9\nit("a", () => {\n  expect(a).toBe(1);\n});\n`),
      `${TEST}it("a", () => {\n  a;\n});\n`,
    );
    const { code, report } = await check(r, process.env["PATH"] ?? "");
    expect(code).toBe(1);
    expect(report.tamper.map((t) => t.rule)).toContain("T02");
  }, 120_000);

  it.each([
    ["does not parse", `${SKIPPED}const x = ;\n`],
    ["is over the size cap", `${SKIPPED}// ${"x".repeat(4_300_000)}\n`],
  ])(
    "a head test file that %s is NOT MEASURED, WF-E327, class repo",
    async (why, head) => {
      const r = jsChange(OK, head);
      const { code, report } = await check(r, process.env["PATH"] ?? "");
      expect(code).toBe(3);
      expect(report.summary.verdict).toBe("error");
      expect(report.summary.error?.code).toBe("WF-E327");
      expect(report.summary.error?.class).toBe("repo");
      expect(report.summary.error?.message).toContain(`src/a.test.ts ${why}`);
    },
    120_000,
  );

  it("a test file with a name no fixed pattern knows is still WF-E327 when it does not parse", async () => {
    // __tests__/ gives it the test role; its name matches none of *.test.*, *.spec.* or test_*.py.
    const r = repo({
      base: {
        "package.json": "{}",
        "src/a.ts": "export const a = 1;\n",
        "__tests__/a.check.ts": OK,
      },
      head: { "__tests__/a.check.ts": `${SKIPPED}const x = ;\n` },
    });
    const { code, report } = await check(r, process.env["PATH"] ?? "");
    expect(code).toBe(3);
    expect(report.summary.error?.code).toBe("WF-E327");
    expect(report.summary.error?.message).toContain("__tests__/a.check.ts does not parse");
  }, 120_000);

  // The folder name is the PR author's choice: a file there that a runner collects by its name
  // still counts (watchdog). One per runner's default naming; Python below needs Python 3.10+.
  it.each([
    ["vitest", "fixtures/rates.test.ts"],
    ["jest", "src/__fixtures__/rates.spec.js"],
  ])(
    "%s: a collected test name under a fixtures folder still counts",
    async (_, path) => {
      const r = repo({
        base: { "package.json": "{}", "src/a.ts": "export const a = 1;\n", [path]: OK },
        head: { [path]: `${SKIPPED}const x = ;\n` },
      });
      const { code, report } = await check(r, process.env["PATH"] ?? "");
      expect(code).toBe(3);
      expect(report.summary.error?.code).toBe("WF-E327");
      expect(report.summary.error?.message).toContain(`${path} does not parse`);
    },
    120_000,
  );

  it.skipIf(SKIP_PY)(
    "pytest: a collected test name under a fixtures folder still counts",
    async () => {
      const r = repo({
        base: {
          ...SKIP_ADDED.base,
          "tests/fixtures/test_rates.py": "def test_r():\n    assert 1\n",
        },
        head: { "tests/fixtures/test_rates.py": "def test_r():\n    assert (\n" },
      });
      const { code, report } = await check(r, pathWith(requirePython()));
      expect(code).toBe(3);
      expect(report.summary.error?.code).toBe("WF-E327");
      expect(report.summary.error?.message).toContain(
        "tests/fixtures/test_rates.py does not parse",
      );
    },
    120_000,
  );

  it("never silent either: an unreadable tests/<odd name>.ts is source by default, so WF-E322", async () => {
    const r = repo({
      base: { "package.json": "{}", "src/a.ts": "export const a = 1;\n", "tests/a.check.ts": OK },
      head: { "tests/a.check.ts": `${SKIPPED}const x = ;\n` },
    });
    const { code, report } = await check(r, process.env["PATH"] ?? "");
    expect(code).toBe(3);
    expect(report.summary.verdict).not.toBe("pass");
    expect(report.summary.error?.code).toBe("WF-E322");
    expect(report.summary.error?.message).toContain("tests/a.check.ts");
  }, 120_000);

  it.skipIf(SKIP_PY)(
    "the watchdog's example: pytest python_files = check_*.py, an unreadable checks/check_rates.py is never silent",
    async () => {
      const r = repo({
        base: {
          "pyproject.toml":
            '[project]\nname = "p"\nversion = "0"\n\n[tool.pytest.ini_options]\npython_files = ["check_*.py"]\n',
          "pkg/a.py": "def f(x):\n    return x + 1\n",
          "checks/check_rates.py": "from pkg.a import f\n\n\ndef test_r():\n    assert f(1) == 2\n",
          // The runner's interpreter by config: a venv Python does not keep its packages when
          // linked under another name on PATH.
          "wouldfail.config.json": JSON.stringify({ python: pytestPythons()[0] ?? "python3" }),
        },
        head: { "checks/check_rates.py": "from pkg.a import f\n\n\ndef test_r():\n    assert (\n" },
      });
      // A Python with pytest, as CI has: without pytest the run stops at WF-E305 before the
      // file is analysed, which is not measured either but names no file.
      const python = pytestPythons()[0];
      if (python === undefined) {
        throw new Error("needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
      }
      // Loud, not a skip or a wrong-reason pass: the configured Python must import pytest.
      const probe = spawnSync(python, ["-I", "-c", "import pytest"], { encoding: "utf8" });
      expect(probe.status, `${python} has no pytest: ${probe.stderr}`).toBe(0);
      const { code, report, stderr } = await check(r, pathWith(python));
      expect(code, stderr).toBe(3);
      expect(report.summary.verdict).not.toBe("pass");
      const named = (report.summary.error?.details ?? []).filter((d) =>
        d.message.includes("checks/check_rates.py"),
      );
      const label = JSON.stringify(report.summary.error?.details.map((d) => [d.code, d.message]));
      expect(
        named.map((d) => d.code),
        label,
      ).toEqual(expect.arrayContaining([expect.stringMatching(/^WF-E32[27]$/)]));
    },
    120_000,
  );

  it("control: a broken sample file in __tests__/fixtures/ that no runner collects stays quiet", async () => {
    const r = repo({
      base: {
        "package.json": "{}",
        "src/a.ts": "export const a = 1;\n",
        "src/a.test.ts": OK,
        "__tests__/fixtures/broken_sample.js": "export const ok = 1;\n",
      },
      // Test role (under __tests__/), in a fixtures folder, and no name a runner collects.
      head: { "__tests__/fixtures/broken_sample.js": "export const broken = ;\n" },
    });
    const { code, report, stderr } = await check(r, process.env["PATH"] ?? "");
    expect(code, stderr).toBe(0);
    expect(report.summary.error).toBeNull();
    // No notice at all: nothing about the file, and no WF-W212, since only a fixture changed and
    // no test process started (WF-W212 needs a test that ran with the real HOME, PE-24).
    expect(report.notices.map((n) => n.code)).toEqual([]);
    expect(report.tamper).toEqual([]);
    expect(stderr).not.toMatch(/WF-E32[67]/);
  }, 120_000);

  it.skipIf(SKIP_PY)(
    "a Python test file that does not parse is WF-E327 too",
    async () => {
      const python = requirePython();
      const r = repo({
        base: SKIP_ADDED.base,
        head: {
          "tests/test_a.py": "import pytest\n\n@pytest.mark.skip\ndef test_f():\n    pass\nx = (\n",
        },
      });
      const { code, report } = await check(r, pathWith(python));
      expect(code).toBe(3);
      expect(report.summary.error?.code).toBe("WF-E327");
    },
    120_000,
  );

  it("a PR that repairs a broken test file is a WARN that names it, never a failed gate", async () => {
    const r = jsChange(`${OK}const x = ;\n`, OK);
    const { code, report } = await check(r, process.env["PATH"] ?? "");
    expect(code).toBe(0);
    expect(report.summary.verdict).toBe("warn");
    expect(report.tamper).toEqual([
      expect.objectContaining({ rule: "T-UNREAD", severity: "warn", file: "src/a.test.ts" }),
    ]);
  }, 120_000);

  it("clean: an honest edit of a Latin-1 test, and a large generated snapshot and fixture", async () => {
    const legacy = jsChange(
      latin1(`${TEST}// caf\u00e9\nit("a", () => {\n  expect(a).toBe(1);\n});\n`),
      latin1(`${TEST}// caf\u00e9 au lait\nit("a", () => {\n  expect(a).toBe(1);\n});\n`),
    );
    const one = await check(legacy, process.env["PATH"] ?? "");
    expect(one.code).toBe(0);
    expect(one.report.summary.verdict).toBe("pass");
    expect(one.report.tamper).toEqual([]);
    const generated = repo({
      base: {
        "package.json": "{}",
        "src/a.test.ts":
          'import { expect, it } from "vitest";\nit("a", () => {\n  expect(1).toMatchSnapshot();\n});\n',
        "src/__snapshots__/a.test.ts.snap": "x\n",
        "__tests__/fixtures/gen.js": "export const x = 1;\n",
      },
      head: {
        "src/__snapshots__/a.test.ts.snap": "y".repeat(5_000_000),
        "__tests__/fixtures/gen.js": `export const x = "${"z".repeat(5_000_000)}";\n`,
      },
    });
    const two = await check(generated, process.env["PATH"] ?? "");
    expect(two.code).toBe(0);
    expect(two.report.summary.verdict).toBe("pass");
    expect(two.report.tamper).toEqual([]);
  }, 120_000);
});
