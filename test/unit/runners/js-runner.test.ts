import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WouldfailError } from "../../../src/core/errors.ts";
import { nodeFs } from "../../../src/core/fs-port.ts";
import type { ParsedResults, TestResult } from "../../../src/core/run-types.ts";
import {
  judgeBaseline,
  judgeInterference,
  parseHits,
  selectFor,
  testIdMapper,
} from "../../../src/runners/baseline.ts";
import {
  chooseRunner,
  nodeFromPath,
  packageOf,
  resolveRunner,
  signalsIn,
} from "../../../src/runners/detect.ts";
import { baselineArgv, JEST_SEQUENCER, mutantArgv } from "../../../src/runners/js-argv.ts";
import { jsTestId, MAX_RESULTS_BYTES, parseJsResults } from "../../../src/runners/js-results.ts";

const TMP = realpathSync(tmpdir());
let made: string[] = [];
afterEach(() => {
  for (const dir of made) {
    rmSync(dir, { recursive: true, force: true });
  }
  made = [];
});

function errorOf(fn: () => unknown): WouldfailError {
  try {
    fn();
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected an error");
}

describe("argv contract (TC-SEL-016, premortem M6, no-bail spec)", () => {
  const input = (runner: "vitest" | "jest", version: string) => ({
    runner,
    entry: "/nm/entry",
    version,
    outputFile: "/out/r.json",
    cacheDir: "/cache/0",
    sequencer: "/out/s.cjs",
    moduleCache: null,
  });

  it("vitest's module cache is off when the installed vitest has one (WF-E331)", () => {
    const argv = (version: string, named = true) =>
      mutantArgv({ ...input("vitest", version), moduleCache: { named, owed: true } }, ["a"], true);
    const reporter = "--reporter=/out/node_modules/r.json.cache.mjs";
    expect(argv("5.1.2")).toEqual(
      expect.arrayContaining([reporter, "--fsModuleCache=false", "--fsModuleCachePath=/cache/0"]),
    );
    expect(argv("4.1.12")).toEqual(
      expect.arrayContaining([
        reporter,
        "--experimental.fsModuleCache=false",
        "--experimental.fsModuleCachePath=/cache/0",
      ]),
    );
    // One that owes a record but does not name the setting would reject the flags.
    const renamed = argv("6.0.0", false);
    expect(renamed).toContain(reporter);
    expect(renamed.filter((a) => a.includes("fsModuleCache"))).toEqual([]);
    const without = mutantArgv(input("vitest", "3.0.9"), ["a"], true);
    expect(without.filter((a) => /fsModuleCache|cache\.mjs/.test(a))).toEqual([]);
  });

  it("vitest per-mutant argv", () => {
    expect(
      mutantArgv(input("vitest", "4.1.12"), ["test/b.test.ts", "test/a.test.ts"], true),
    ).toEqual([
      "/nm/entry",
      "run",
      "test/a.test.ts",
      "test/b.test.ts",
      "--reporter=json",
      "--outputFile=/out/r.json",
      "--no-cache",
      "--coverage.enabled=false",
      "--typecheck.ignoreSourceErrors=true",
      "--allowOnly",
      "--passWithNoTests",
      "--watch=false",
      "--no-file-parallelism",
      "--maxWorkers=1",
      "--bail=1",
    ]);
    expect(mutantArgv(input("vitest", "5.1.2"), ["-x.test.ts"], false)).toEqual(
      expect.arrayContaining(["./-x.test.ts", "--update=none"]),
    );
    expect(mutantArgv(input("vitest", "5.1.2"), ["a"], false)).not.toContain("--bail=1");
  });

  it("jest per-mutant argv uses a private cache and the path-order sequencer", () => {
    expect(mutantArgv(input("jest", "29.7.0"), ["test/a.test.js"], true)).toEqual([
      "/nm/entry",
      "--runTestsByPath",
      "test/a.test.js",
      "--runInBand",
      "--bail=1",
      "--ci",
      "--coverage=false",
      "--watchman=false",
      "--json",
      "--reporters=default",
      "--outputFile=/out/r.json",
      "--cacheDirectory=/cache/0",
      "--testSequencer=/out/s.cjs",
      "--passWithNoTests",
      "--watchAll=false",
    ]);
  });

  it("baseline argv runs related tests with runner parallelism and no bail", () => {
    const v = baselineArgv(input("vitest", "4.1.12"), ["src/a.ts"], 3);
    expect(v.slice(0, 4)).toEqual(["/nm/entry", "related", "src/a.ts", "--run"]);
    expect(v).toContain("--maxWorkers=3");
    expect(v.some((a) => a.startsWith("--bail"))).toBe(false);
    const j = baselineArgv(input("jest", "29.7.0"), ["src/a.js"], 2);
    expect(j.slice(0, 3)).toEqual(["/nm/entry", "--findRelatedTests", "src/a.js"]);
    expect(j).toContain("--passWithNoTests");
  });

  it("vitest 3 gets a worker minimum of 1 wherever a maximum is set, and no other runner does", () => {
    const both = (runner: "vitest" | "jest", version: string) => [
      baselineArgv(input(runner, version), ["src/a.ts"], 2),
      mutantArgv(input(runner, version), ["test/a.test.ts"], true),
    ];
    for (const version of ["3.0.0", "3.0.9", "3.2.3", "3.2.4", "3.2.7"]) {
      for (const argv of both("vitest", version)) {
        expect(argv, version).toContain("--minWorkers=1");
      }
    }
    for (const argv of [
      ...both("vitest", "4.0.0"),
      ...both("vitest", "4.1.12"),
      ...both("vitest", "5.1.2"),
      ...both("jest", "29.7.0"),
    ]) {
      expect(argv).not.toContain("--minWorkers=1");
    }
  });

  it("the jest sequencer orders by path and keeps no history", () => {
    const module = { exports: {} as unknown };
    new Function("module", JEST_SEQUENCER)(module);
    const Sequencer = module.exports as new () => {
      sort(t: Array<{ path: string }>): Array<{ path: string }>;
    };
    const sorted = new Sequencer().sort([{ path: "/b" }, { path: "/a" }, { path: "/c" }]);
    expect(sorted.map((t) => t.path)).toEqual(["/a", "/b", "/c"]);
  });
});

describe("results parsing (02 §2.9.2, SEC-70, TC-SEC-077)", () => {
  const root = "/sb/w";
  const json = {
    testResults: [
      {
        name: "/sb/w/test/a.test.ts",
        status: "failed",
        message: "",
        startTime: 1000,
        endTime: 1250,
        assertionResults: [
          {
            ancestorTitles: ["suite"],
            title: "ok",
            status: "passed",
            failureMessages: [],
            duration: 3,
          },
          {
            ancestorTitles: ["suite", "inner"],
            title: "bad",
            status: "failed",
            failureMessages: ["\u001b[31mexpected 1 to be 2\u001b[39m"],
          },
          { ancestorTitles: [], title: "later", status: "pending", failureMessages: [] },
          { ancestorTitles: [], title: "weird", status: "unknown" },
        ],
      },
      {
        name: "/sb/w/test/b.test.ts",
        status: "failed",
        message: "SyntaxError: boom",
        assertionResults: [],
      },
      { name: "/elsewhere/c.test.ts", status: "failed", testExecError: { message: "exec" } },
    ],
  };

  it("maps statuses, ids, load errors and durations", () => {
    const parsed = parseJsResults(Buffer.from(JSON.stringify(json)), [root]);
    if (parsed.kind !== "ok") {
      throw new Error(parsed.kind);
    }
    const r = parsed.results;
    expect(r.tests.map((t) => [t.id, t.outcome])).toEqual([
      ["test/a.test.ts::suite > ok", "passed"],
      ["test/a.test.ts::suite > inner > bad", "failed"],
      ["test/a.test.ts::later", "skipped"],
    ]);
    expect(r.tests[1]?.message).toBe("expected 1 to be 2");
    expect(r.fileErrors).toEqual([
      { file: "test/b.test.ts", message: "SyntaxError: boom" },
      { file: "/elsewhere/c.test.ts", message: "exec" },
    ]);
    expect(r.fileDurations.get("test/a.test.ts")).toBe(250);
    expect(jsTestId("f", [], "t")).toBe("f::t");
  });

  it("refuses oversize, malformed and polluting input without side effects", () => {
    expect(parseJsResults(Buffer.alloc(MAX_RESULTS_BYTES + 1), [root]).kind).toBe("too-large");
    expect(parseJsResults(Buffer.from("{"), [root]).kind).toBe("malformed");
    expect(parseJsResults(Buffer.from("[]"), [root]).kind).toBe("malformed");
    expect(parseJsResults(Buffer.from('{"testResults":[1]}'), [root]).kind).toBe("malformed");
    const polluting = '{"__proto__":{"isAdmin":true},"testResults":[]}';
    expect(parseJsResults(Buffer.from(polluting), [root]).kind).toBe("ok");
    expect(({} as { isAdmin?: boolean }).isAdmin).toBeUndefined();
  });
});

describe("runner detection (FR-07, NFR-08, WF-E207)", () => {
  function repo(): string {
    const dir = realpathSync(mkdtempSync(join(TMP, "det-")));
    made.push(dir);
    return dir;
  }

  it("finds the owning package and its signals", () => {
    const dir = repo();
    mkdirSync(join(dir, "packages", "web", "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { jest: "29" } }));
    writeFileSync(join(dir, "packages", "web", "vitest.config.ts"), "");
    expect(packageOf(nodeFs, dir, "packages/web/src/a.ts")).toBe("packages/web");
    expect(packageOf(nodeFs, dir, "lib/a.js")).toBe("");
    expect(signalsIn(nodeFs, join(dir, "packages", "web"))).toMatchObject({
      vitest: true,
      jest: false,
    });
    expect(signalsIn(nodeFs, dir)).toMatchObject({ vitest: false, jest: true });
  });

  it("picks one runner or refuses ambiguity", () => {
    expect(chooseRunner({ vitest: true, jest: false }, "auto", "x")).toBe("vitest");
    expect(chooseRunner({ vitest: false, jest: false }, "auto", "x")).toBeNull();
    expect(chooseRunner({ vitest: true, jest: true }, "jest", "x")).toBe("jest");
    expect(errorOf(() => chooseRunner({ vitest: true, jest: true }, "auto", "x")).code).toBe(
      "WF-E207",
    );
    expect(errorOf(() => chooseRunner({ vitest: true, jest: true }, "auto", "x")).hint).toContain(
      'set "runner"',
    );
  });

  it("TC-SCP-018: both installed, one config file: the configured runner wins", () => {
    const both = { vitest: true, jest: true };
    expect(chooseRunner({ ...both, vitestConfig: true }, "auto", "x")).toBe("vitest");
    expect(chooseRunner({ ...both, jestConfig: true }, "auto", "x")).toBe("jest");
    const twice = { ...both, vitestConfig: true, jestConfig: true };
    expect(errorOf(() => chooseRunner(twice, "auto", "x")).code).toBe("WF-E207");
    const dir = repo();
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "*", jest: "*" } }),
    );
    writeFileSync(join(dir, "vitest.config.ts"), "export default {};\n");
    expect(chooseRunner(signalsIn(nodeFs, dir), "auto", "x")).toBe("vitest");
  });

  it("resolves the runner upward, checks floors and entries", () => {
    const dir = repo();
    const pkg = join(dir, "node_modules", "vitest");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "2.1.9" }));
    mkdirSync(join(dir, "sub"));
    const low = errorOf(() => resolveRunner(nodeFs, join(dir, "sub"), "vitest"));
    expect([low.code, low.message]).toEqual(["WF-E304", "vitest >=3.0 required, found 2.1.9"]);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "4.1.12" }));
    expect(errorOf(() => resolveRunner(nodeFs, dir, "vitest")).code).toBe("WF-E303");
    writeFileSync(join(pkg, "vitest.mjs"), "");
    expect(resolveRunner(nodeFs, join(dir, "sub"), "vitest")).toEqual({
      runner: "vitest",
      entry: join(pkg, "vitest.mjs"),
      version: "4.1.12",
    });
    expect(errorOf(() => resolveRunner(nodeFs, join(dir, "sub"), "jest")).code).toBe("WF-E303");
  });

  it("WF-E333: a Plug'n'Play repo names that instead of the runner being missing", () => {
    const outer = repo();
    // A user-level .yarnrc.yml above the repository is never read (it would name every repo).
    writeFileSync(join(outer, ".yarnrc.yml"), "nodeLinker: pnp\n");
    const dir = join(outer, "proj");
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "pkg"));
    expect(errorOf(() => resolveRunner(nodeFs, join(dir, "pkg"), "vitest")).code).toBe("WF-E303");
    writeFileSync(join(dir, ".pnp.cjs"), "");
    const pnp = errorOf(() => resolveRunner(nodeFs, join(dir, "pkg"), "vitest"));
    expect(pnp.code).toBe("WF-E333");
    expect(pnp.message).toContain("Plug'n'Play");
    expect(pnp.hint).toContain("nodeLinker: node-modules");
  });

  it("a workspace package's own node_modules wins over a Plug'n'Play root", () => {
    const dir = repo();
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".pnp.cjs"), "");
    writeFileSync(join(dir, ".yarnrc.yml"), "nodeLinker: pnp\n");
    const pkg = join(dir, "packages", "a");
    mkdirSync(join(pkg, "node_modules", "vitest"), { recursive: true });
    writeFileSync(
      join(pkg, "node_modules", "vitest", "package.json"),
      JSON.stringify({ version: "4.1.12" }),
    );
    writeFileSync(join(pkg, "node_modules", "vitest", "vitest.mjs"), "");
    expect(resolveRunner(nodeFs, pkg, "vitest").version).toBe("4.1.12");
    // A sibling package without its own runner gets WF-E333 from the root's Plug'n'Play.
    mkdirSync(join(dir, "packages", "b"));
    expect(errorOf(() => resolveRunner(nodeFs, join(dir, "packages", "b"), "vitest")).code).toBe(
      "WF-E333",
    );
  });

  it("node comes from the child PATH, else this process", () => {
    const dir = repo();
    writeFileSync(join(dir, "node"), "");
    symlinkSync(join(dir, "node"), join(dir, "node2"));
    expect(nodeFromPath(nodeFs, `relative:${dir}`, "/fallback")).toBe(join(dir, "node"));
    expect(nodeFromPath(nodeFs, "/nope", "/fallback")).toBe("/fallback");
    expect(nodeFromPath(nodeFs, undefined, "/fallback")).toBe("/fallback");
  });
});

const t = (id: string, outcome: TestResult["outcome"]): TestResult => ({
  id,
  file: id.slice(0, id.indexOf("::")),
  outcome,
  message: null,
  durationMs: 1,
});
const results = (
  tests: TestResult[],
  fileErrors: Array<{ file: string; message: string }> = [],
): ParsedResults => ({
  tests,
  fileErrors,
  fileDurations: new Map(),
});

describe("baseline judgement (R10, R11, R-PM7, N-PM-21)", () => {
  const ok = results([t("a::x", "passed"), t("b::y", "passed")]);
  it("green, red, flaky, and a one-run baseline", () => {
    expect(judgeBaseline(ok, ok)).toEqual({ kind: "green" });
    const red = results([t("a::x", "failed"), t("b::y", "passed")]);
    expect(judgeBaseline(red, red)).toEqual({ kind: "red", failing: ["a::x"] });
    expect(judgeBaseline(ok, red)).toEqual({ kind: "flaky", tests: ["a::x"] });
    expect(judgeBaseline(red, null)).toEqual({ kind: "red", failing: ["a::x"] });
    expect(judgeBaseline(ok, null)).toEqual({ kind: "green" });
    const fewer = results([t("a::x", "passed")]);
    expect(judgeBaseline(ok, fewer)).toEqual({ kind: "flaky", tests: ["b::y"] });
    const loadErr = results([], [{ file: "c", message: "boom" }]);
    expect(judgeBaseline(loadErr, loadErr)).toEqual({ kind: "red", failing: ["c::<load>"] });
  });

  it("failures only under instrumentation are checked once more", () => {
    const instrumentedOnly = results([t("a::x", "failed"), t("b::y", "passed")]);
    const verdict = judgeBaseline(instrumentedOnly, ok);
    expect(verdict).toEqual({ kind: "check-interference", failing: ["a::x"] });
    expect(judgeInterference(["a::x"], instrumentedOnly)).toEqual({
      kind: "interference",
      files: ["a"],
    });
    expect(judgeInterference(["a::x"], ok)).toEqual({ kind: "flaky", tests: ["a::x"] });
  });
});

describe("selection from probe hits (TC-SEL-001, TC-SEL-006, TC-SEL-007, TC-SEL-013)", () => {
  const hits = parseHits(
    [
      JSON.stringify({ k: 1, f: "/sb/w/test/a.test.ts", t: "suite > reaches" }),
      JSON.stringify({ k: 1, f: "/sb/w/test/b.test.ts", t: null }),
      JSON.stringify({ k: 2, f: null, t: null }),
      JSON.stringify({ k: 3, f: "/outside/x.test.ts", t: "x" }),
      "garbage",
      JSON.stringify({ k: "no" }),
      "",
    ].join("\n"),
  );
  const context = {
    candidates: ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"],
    interference: [] as string[],
    relative: (abs: string) => abs.replace("/sb/w/", ""),
    idOf: testIdMapper([
      t("test/a.test.ts::suite > reaches", "passed"),
      t("test/a.test.ts::suite > other", "passed"),
    ]),
  };

  it("selects the files whose hits include the site, with attributed names", () => {
    expect(hits).toHaveLength(4);
    expect(selectFor(1, hits, context)).toEqual({
      tests: ["test/a.test.ts", "test/b.test.ts"],
      coveringTests: ["test/a.test.ts::suite > reaches"],
    });
    expect(selectFor(2, hits, context).tests).toEqual(context.candidates);
    expect(selectFor(3, hits, context).tests).toEqual([]);
    expect(selectFor(9, hits, context).tests).toEqual([]);
    expect(selectFor(9, hits, { ...context, interference: ["test/c.test.ts"] }).tests).toEqual([
      "test/c.test.ts",
    ]);
  });

  it("maps jest's space-joined names to canonical ids", () => {
    const idOf = testIdMapper([t("f::outer > inner > case", "passed")]);
    expect(idOf("f", "outer inner case")).toBe("f::outer > inner > case");
    expect(idOf("f", "outer > inner > case")).toBe("f::outer > inner > case");
    expect(idOf("f", "nope")).toBeNull();
    expect(idOf("g", "x")).toBeNull();
  });
});
