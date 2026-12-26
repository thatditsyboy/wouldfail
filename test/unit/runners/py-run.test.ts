import { describe, expect, it } from "vitest";
import type { FsPort } from "../../../src/core/ports.ts";
import {
  byFile,
  isTestFile,
  nodeDurations,
  packagePythonFiles,
  parsedFromPytest,
  pythonPath,
  staticCandidates,
} from "../../../src/runners/py-run.ts";
import type { PytestResult } from "../../../src/runners/pytest.ts";

function result(outcomes: PytestResult["outcomes"], exitstatus: number): PytestResult {
  return { collected: outcomes.length, items: [], outcomes, loaded: true, exitstatus, hits: null };
}

const fsOf = (files: Record<string, string>, dirs: readonly string[] = []): FsPort =>
  ({
    readFile: (p: string) => (p in files ? Buffer.from(files[p] as string) : null),
    lstat: (p: string) =>
      dirs.includes(p) ? { kind: "dir" } : p in files ? { kind: "file" } : null,
  }) as unknown as FsPort;

describe("py-run", () => {
  it("lists package Python files without virtualenvs and caches", () => {
    const seed = [
      "app/pkg/a.py",
      "app/tests/test_a.py",
      "app/.venv/lib/x.py",
      "app/env2/pyvenv.cfg",
      "app/env2/lib/y.py",
      "app/pkg/__pycache__/a.py",
      "other/b.py",
      "app/README.md",
    ];
    expect(packagePythonFiles(seed, "app")).toEqual(["pkg/a.py", "tests/test_a.py"]);
    expect(packagePythonFiles(["a.py", "venv/x.py"], "")).toEqual(["a.py"]);
    expect(isTestFile("tests/test_a.py")).toBe(true);
    expect(isTestFile("a_test.py")).toBe(true);
    expect(isTestFile("tests/conftest.py")).toBe(false);
  });

  it("maps outcomes, collection errors and durations; refuses results a clean exit contradicts", () => {
    const r = result(
      [
        { nodeid: "tests/test_a.py::t", outcome: "passed", durationMs: 2, message: null },
        { nodeid: "tests/test_a.py::T::u[1]", outcome: "xpassed", durationMs: 3, message: null },
        { nodeid: "tests/test_a.py::s", outcome: "skipped", durationMs: 1, message: null },
        { nodeid: "tests/test_a.py::x", outcome: "xfailed", durationMs: 1, message: null },
        { nodeid: "tests/test_a.py::e", outcome: "error", durationMs: 1, message: "fixture" },
        { nodeid: "tests/test_b.py", outcome: "error", durationMs: 0, message: null },
      ],
      1,
    );
    const parsed = parsedFromPytest(r, "app", 1);
    expect(parsed?.tests.map((t) => [t.id, t.file, t.outcome])).toEqual([
      ["tests/test_a.py::t", "app/tests/test_a.py", "passed"],
      ["tests/test_a.py::T::u[1]", "app/tests/test_a.py", "passed"],
      ["tests/test_a.py::s", "app/tests/test_a.py", "skipped"],
      ["tests/test_a.py::x", "app/tests/test_a.py", "xfailed"],
      ["tests/test_a.py::e", "app/tests/test_a.py", "failed"],
    ]);
    expect(parsed?.fileErrors).toEqual([
      { file: "app/tests/test_b.py", message: "collection error" },
    ]);
    expect(parsed?.fileDurations.get("app/tests/test_a.py")).toBe(8);
    expect(
      nodeDurations(parsed ?? { tests: [], fileErrors: [], fileDurations: new Map() }).get(
        "tests/test_a.py::t",
      ),
    ).toBe(2);
    // Review M1 (P4-W4): failures claimed by a process that exited 0 are not evidence.
    expect(parsedFromPytest(r, "", 0)).toBeNull();
    const clean = result(
      [{ nodeid: "t.py::t", outcome: "passed", durationMs: 1, message: null }],
      1,
    );
    expect(parsedFromPytest(clean, "", 0)).toBeNull();
    expect(parsedFromPytest({ ...clean, exitstatus: 0 }, "", 0)?.tests).toHaveLength(1);
  });

  it("puts sandbox source roots before the plugin directory", () => {
    const fs = fsOf(
      {
        "/s/app/pyproject.toml":
          '[tool.pytest.ini_options]\npythonpath = ["lib", "../up", "/abs", "."]\n',
      },
      ["/s/app/src"],
    );
    expect(pythonPath(fs, "/s/app", "/run/py")).toBe("/s/app:/s/app/src:/s/app/lib:/run/py");
  });

  it("asks the helper for candidates with test files and ini pythonpath", () => {
    let request: unknown = null;
    const helper = {
      imports: (r: unknown) => {
        request = r;
        return { candidates: new Map([["pkg/a.py", ["tests/test_a.py"]]]), unparsed: [] };
      },
      validate: () => [],
    };
    const out = staticCandidates(
      helper,
      fsOf({ "/s/pytest.ini": "[pytest]\npythonpath = src\n" }),
      {
        root: "/s",
        files: ["pkg/a.py", "tests/test_a.py", "tests/conftest.py"],
        targets: ["pkg/a.py"],
      },
    );
    expect(out.get("pkg/a.py")).toEqual(["tests/test_a.py"]);
    expect(request).toEqual({
      root: "/s",
      files: ["pkg/a.py", "tests/test_a.py", "tests/conftest.py"],
      tests: ["tests/test_a.py"],
      targets: ["pkg/a.py"],
      pythonpath: ["src"],
    });
  });

  it("groups mutants by file", () => {
    const m = (id: string, file: string) => ({ id, file }) as never;
    expect(
      [...byFile([m("m1", "a.py"), m("m2", "b.py"), m("m3", "a.py")]).entries()].map(([f, l]) => [
        f,
        l.length,
      ]),
    ).toEqual([
      ["a.py", 2],
      ["b.py", 1],
    ]);
  });
});
