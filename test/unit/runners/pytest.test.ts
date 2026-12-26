import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../src/core/errors.ts";
import type { FsPort } from "../../../src/core/ports.ts";
import {
  MAX_RESULT_BYTES,
  nodeFile,
  parsePytestResult,
  pluginModuleName,
  pytestArgv,
  pytestRunEnv,
  selectTests,
  stagePlugin,
  writePluginSettings,
} from "../../../src/runners/pytest.ts";

const PLUGINS = { xdist: false, cov: false, randomly: false };

describe("pytest argv (TC-SEL-016, pytest column)", () => {
  it("per-mutant run", () => {
    expect(
      pytestArgv({
        python: "/v/bin/python",
        testFiles: ["tests/a.py", "tests/b.py"],
        plugin: "m0a1b2c3d4",
        env: PLUGINS,
        bail: true,
      }),
    ).toEqual([
      "/v/bin/python",
      "-m",
      "pytest",
      "tests/a.py",
      "tests/b.py",
      "-x",
      "-q",
      "-p",
      "no:cacheprovider",
      "-p",
      "m0a1b2c3d4",
    ]);
  });

  it("adds -n0, --no-cov and -p no:randomly only when those plugins exist", () => {
    const argv = pytestArgv({
      python: "py",
      testFiles: ["t.py"],
      plugin: "m00000000",
      env: { xdist: true, cov: true, randomly: true },
      bail: true,
    });
    expect(argv.slice(-4)).toEqual(["-n0", "--no-cov", "-p", "no:randomly"]);
  });

  it("the fused baseline does not bail", () => {
    expect(
      pytestArgv({
        python: "py",
        testFiles: ["t.py"],
        plugin: "m00000000",
        env: PLUGINS,
        bail: false,
      }),
    ).not.toContain("-x");
  });
});

function memoryFs(): FsPort & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    readFile: (p) => (files.has(p) ? Buffer.from(files.get(p) ?? "") : null),
    lstat: () => null,
    realpath: (p) => p,
    writeFile: (p, d) => {
      files.set(p, d.toString());
    },
    remove: (p) => {
      files.delete(p);
    },
    mkdirp: () => undefined,
    rename: (a, b) => {
      files.set(b, files.get(a) ?? "");
      files.delete(a);
    },
  };
}

describe("plugin staging (AI T12, TC-SEL-023)", () => {
  it("uses a random neutral module name and a sidecar settings file", () => {
    const name = pluginModuleName(() => "0123456789abcdef");
    expect(name).toBe("m0123456789abcdef");
    expect(() => pluginModuleName(() => "wouldfail")).toThrow(WouldfailError);
    const fs = memoryFs();
    const staged = stagePlugin(fs, Buffer.from("# plugin"), "/run/py", name, {
      out: "/run/out/r.json",
      trace: new Map([["/run/s0/pkg/a.py", [3, 4]]]),
      select: null,
      loaded: null,
      marker: null,
    });
    expect(staged).toEqual({ module: name, path: `/run/py/${name}.py` });
    expect([...fs.files.keys()].sort()).toEqual([`/run/py/${name}.json`, `/run/py/${name}.py`]);
    for (const path of fs.files.keys()) {
      expect(path.toLowerCase()).not.toContain("wouldfail");
    }
    expect(JSON.parse(fs.files.get(`/run/py/${name}.json`) ?? "")).toEqual({
      out: "/run/out/r.json",
      trace: { "/run/s0/pkg/a.py": [3, 4] },
      select: null,
      loaded: null,
      marker: null,
    });
    writePluginSettings(fs, "/run/py", name, {
      out: "/o",
      trace: null,
      select: ["t::a"],
      loaded: "/s/a.py",
      marker: "/m",
    });
    expect(JSON.parse(fs.files.get(`/run/py/${name}.json`) ?? "")).toEqual({
      out: "/o",
      trace: null,
      select: ["t::a"],
      loaded: "/s/a.py",
      marker: "/m",
    });
  });
});

const RESULT = {
  version: 1,
  collected: 4,
  items: [
    "tests/test_a.py::test_x",
    "tests/test_a.py::T::test_y[1]",
    "tests/test_b.py::test_z",
    "other/test_c.py::test_w",
  ],
  outcomes: [
    { nodeid: "tests/test_a.py::test_x", outcome: "passed", durationMs: 3, message: null },
    {
      nodeid: "tests/test_a.py::T::test_y[1]",
      outcome: "failed",
      durationMs: 4,
      message: "assert 1 == 2",
    },
  ],
  loaded: true,
  exitstatus: 1,
  hits: {
    "/s/pkg/a.py": {
      "3": { tests: ["tests/test_a.py::test_x"], collectors: [], unattributed: false },
      "4": { tests: ["tests/test_a.py::T::test_y[1]"], collectors: [], unattributed: false },
      "1": { tests: [], collectors: ["tests/test_a.py"], unattributed: false },
      "9": { tests: [], collectors: [], unattributed: true },
    },
  },
};

describe("review fixes for the runner", () => {
  it("m5: a test path that starts with `-` is never read as an option", () => {
    const argv = pytestArgv({
      python: "py",
      testFiles: ["-x.py", "tests/t.py"],
      plugin: "m00000000",
      env: PLUGINS,
      bail: true,
    });
    expect(argv.slice(3, 5)).toEqual(["./-x.py", "tests/t.py"]);
  });

  it("m7: every run writes no bytecode and uses a fresh pycache prefix", () => {
    expect(pytestRunEnv("/run/s0/.pyc-17")).toEqual({
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONPYCACHEPREFIX: "/run/s0/.pyc-17",
    });
  });
});

describe("plugin results (02 §2.9.2)", () => {
  it("parses into Maps keyed by path", () => {
    const r = parsePytestResult(Buffer.from(JSON.stringify(RESULT)));
    expect(r.hits?.get("/s/pkg/a.py")?.get(3)?.tests).toEqual(["tests/test_a.py::test_x"]);
    expect(r.outcomes[1]?.outcome).toBe("failed");
    expect(r.loaded).toBe(true);
  });

  it("keeps __proto__ as an ordinary key (SEC-70)", () => {
    const text = JSON.stringify(RESULT).replace('"/s/pkg/a.py"', '"__proto__"');
    const r = parsePytestResult(Buffer.from(text));
    expect(r.hits?.has("__proto__")).toBe(true);
    expect(({} as Record<string, unknown>)["3"]).toBeUndefined();
  });

  it("refuses anything malformed or oversized", () => {
    const bad: unknown[] = [
      { ...RESULT, version: 2 },
      { ...RESULT, outcomes: [{ nodeid: "x", outcome: "weird", durationMs: 1, message: null }] },
      { ...RESULT, outcomes: [{ nodeid: "x", outcome: "passed", durationMs: -1, message: null }] },
      { ...RESULT, outcomes: [{ nodeid: "x", outcome: "passed", durationMs: 1, message: 3 }] },
      { ...RESULT, outcomes: "x" },
      { ...RESULT, loaded: "yes" },
      { ...RESULT, exitstatus: "1" },
      { ...RESULT, items: [1] },
      { ...RESULT, hits: { f: { x: { tests: [], collectors: [], unattributed: false } } } },
      { ...RESULT, hits: { f: { "1": { tests: [], collectors: [], unattributed: 1 } } } },
      { ...RESULT, hits: [] },
      [],
    ];
    for (const value of bad) {
      expect(() => parsePytestResult(Buffer.from(JSON.stringify(value)))).toThrow(WouldfailError);
    }
    expect(() => parsePytestResult(Buffer.from("{"))).toThrow(/not JSON/);
    expect(() => parsePytestResult(Buffer.alloc(MAX_RESULT_BYTES + 1, 0x20))).toThrow(/50 MiB/);
  });
});

describe("selection from the probe (02 §2.6, TC-SEL-007 pytest part)", () => {
  const result = parsePytestResult(Buffer.from(JSON.stringify(RESULT)));
  const candidates = new Set(["tests/test_a.py", "tests/test_b.py"]);

  it("selects exact node IDs that hit the site lines", () => {
    expect(selectTests({ file: "/s/pkg/a.py", line: 3, endLine: 4 }, result, candidates)).toEqual([
      "tests/test_a.py::T::test_y[1]",
      "tests/test_a.py::test_x",
    ]);
  });

  it("module-level and start-up hits select every collected candidate test", () => {
    const all = [
      "tests/test_a.py::T::test_y[1]",
      "tests/test_a.py::test_x",
      "tests/test_b.py::test_z",
    ];
    expect(selectTests({ file: "/s/pkg/a.py", line: 1, endLine: 1 }, result, candidates)).toEqual(
      all,
    );
    expect(selectTests({ file: "/s/pkg/a.py", line: 9, endLine: 9 }, result, candidates)).toEqual(
      all,
    );
  });

  it("no hit means not reached", () => {
    expect(selectTests({ file: "/s/pkg/a.py", line: 5, endLine: 8 }, result, candidates)).toEqual(
      [],
    );
    expect(selectTests({ file: "/s/pkg/b.py", line: 1, endLine: 1 }, result, candidates)).toEqual(
      [],
    );
    expect(
      selectTests(
        { file: "/s/pkg/a.py", line: 1, endLine: 1 },
        { hits: null, items: [] },
        candidates,
      ),
    ).toEqual([]);
  });

  it("node file", () => {
    expect(nodeFile("a/test_x.py::T::t[1::2]")).toBe("a/test_x.py");
    expect(nodeFile("a/test_x.py")).toBe("a/test_x.py");
  });
});
