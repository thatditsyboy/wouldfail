import { describe, expect, it } from "vitest";
import {
  baselineDetails,
  jsReaching,
  jsRerun,
  pyReaching,
  pyRerun,
  reachNote,
  shellWord,
} from "../../../src/runners/baseline-advice.ts";
import type { HitOwners } from "../../../src/runners/pytest.ts";
import type { Job } from "../../../src/runners/run-context.ts";
import type { Sandbox } from "../../../src/sandbox/space.ts";

const job = (over: Partial<Job>): Job =>
  ({ pkg: "", resolved: null, cmd: null, mutants: [], ...over }) as Job;
const vitest = { runner: "vitest", entry: "/x/vitest.mjs", version: "4.1.12" } as const;
const jest = { runner: "jest", entry: "/x/bin/jest.js", version: "29.7.0" } as const;

describe("DX-5 re-run command", () => {
  it("quotes only what the shell would split or expand", () => {
    expect(shellWord("test/a.test.ts")).toBe("test/a.test.ts");
    expect(shellWord("tests/t.py::test_x[1 2]")).toBe("'tests/t.py::test_x[1 2]'");
    expect(shellWord("it's")).toBe("'it'\\''s'");
    expect(shellWord("$(rm -rf ~)")).toBe("'$(rm -rf ~)'");
  });

  it("runs the failing files with the package's runner, from the repository root", () => {
    const ids = ["test/a.test.ts::fails", "test/a.test.ts::also", "test/b.test.ts::x"];
    expect(jsRerun(job({ resolved: vitest }), [])(ids)).toBe(
      "npx vitest run test/a.test.ts test/b.test.ts",
    );
    expect(jsRerun(job({ resolved: jest }), [])(ids)).toBe(
      "npx jest test/a.test.ts test/b.test.ts",
    );
    expect(
      jsRerun(
        job({ resolved: vitest, pkg: "packages/core" }),
        [],
      )(["packages/core/t/a.test.ts::x"]),
    ).toBe("cd packages/core && npx vitest run t/a.test.ts");
  });

  it("with no test ids, re-runs what the baseline ran: the tests related to the sources", () => {
    const none = ["<no results from the test runner>"];
    expect(jsRerun(job({ resolved: vitest }), ["src/a.ts"])(none)).toBe(
      "npx vitest related --run src/a.ts",
    );
    expect(jsRerun(job({ resolved: jest }), ["src/a.ts"])(none)).toBe(
      "npx jest --findRelatedTests src/a.ts",
    );
  });

  it("--cmd re-runs the command itself", () => {
    expect(jsRerun(job({ cmd: "make test" }), [])(["<cmd>"])).toBe("make test");
  });

  it("pytest: node ids with the interpreter wouldfail used, repo-relative when inside the repo", () => {
    const py = job({ pkg: "svc" });
    const rerun = pyRerun(py, "/r", "/r/.venv/bin/python", ["tests"]);
    expect(rerun(["tests/test_a.py::test_x[1 2]"])).toBe(
      "cd svc && ../.venv/bin/python -m pytest 'tests/test_a.py::test_x[1 2]'",
    );
    expect(rerun(["<no results from pytest>"])).toBe(
      "cd svc && ../.venv/bin/python -m pytest tests",
    );
    expect(pyRerun(job({}), "/r", "/usr/bin/python3", [])(["t.py::a"])).toBe(
      "/usr/bin/python3 -m pytest t.py::a",
    );
  });
});

describe("DX-5 which failing tests run the changed lines", () => {
  const sandbox = { dir: "/s/0/w", root: "/s/0" } as Sandbox;
  const tests = [
    { id: "test/a.test.ts::suite > fails", file: "test/a.test.ts" },
    { id: "test/b.test.ts::other", file: "test/b.test.ts" },
    { id: "test/c.test.ts::loads", file: "test/c.test.ts" },
  ] as never;

  it("JS: a hit attributed to the test, or module-level code in its file", () => {
    const hits = [
      { k: 0, f: "/s/0/w/test/a.test.ts", t: "suite > fails" },
      { k: 1, f: "/s/0/w/test/c.test.ts", t: null },
      { k: 2, f: null, t: "other" },
      { k: 3, f: "/elsewhere/test/b.test.ts", t: "other" },
    ];
    const ids = ["test/a.test.ts::suite > fails", "test/b.test.ts::other", "test/c.test.ts::loads"];
    expect([...jsReaching(ids, hits, tests, sandbox)].sort()).toEqual([
      "test/a.test.ts::suite > fails",
      "test/c.test.ts::loads",
    ]);
  });

  it("Python: an owning test, or a test in the module that collected the line", () => {
    const owners = (tests: string[], collectors: string[]): HitOwners => ({
      tests,
      collectors,
      unattributed: false,
    });
    const hits = new Map([
      [
        "/s/0/w/pkg/calc.py",
        new Map([
          [3, owners(["tests/test_a.py::test_x"], [])],
          [9, owners([], ["tests/test_c.py"])],
        ]),
      ],
    ]);
    const ids = ["tests/test_a.py::test_x", "tests/test_b.py::test_y", "tests/test_c.py::test_z"];
    expect([...pyReaching(ids, hits)].sort()).toEqual([
      "tests/test_a.py::test_x",
      "tests/test_c.py::test_z",
    ]);
    expect(pyReaching(ids, null).size).toBe(0);
  });

  it("details: reaching ids first and marked, at most 10, then the re-run of those", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `t/${String(i).padStart(2, "0")}.test.ts::x`);
    const advice = {
      reaching: new Set([ids[11] as string]),
      rerun: (picked: readonly string[]) => `run ${picked.join(" ")}`,
    };
    const lines = baselineDetails("failing", ids, advice);
    expect(lines[0]).toBe("failing: t/11.test.ts::x (runs the changed lines)");
    expect(lines.filter((l) => l.startsWith("failing: "))).toHaveLength(10);
    expect(lines.at(-1)).toBe("re-run locally: run t/11.test.ts::x");
    expect(reachNote(ids, advice)).toBe("; 1 of them run the changed lines");
    // None reach: every id is re-run.
    const none = baselineDetails("flaky", ids.slice(0, 2), { ...advice, reaching: new Set() });
    expect(none.at(-1)).toBe("re-run locally: run t/00.test.ts::x t/01.test.ts::x");
    expect(baselineDetails("flaky", ["a::b"], null)).toEqual(["flaky: a::b"]);
    expect(reachNote(ids, null)).toBe("");
  });
});
