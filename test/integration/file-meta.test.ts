/**
 * TC-EXE-059. P4-D16 / PE-16 and the size extension: file metadata must not tell a mutant run from a
 * canary or baseline run. Each repro is a test whose only kill is a metadata check (mtime, ctime,
 * birthtime, inode or size of the mutated files, or a changed file against an unchanged one), so
 * a run that tells them apart fakes every kill and passes its canaries: a false PASS. None may
 * PASS, on vitest, jest or pytest. `WOULDFAIL_TEST_FILE_META_RUNS` repeats each (20 for the
 * closing evidence), and `WOULDFAIL_TEST_FILE_META_TABLE` names a file for the per-run results.
 *
 * Then the other side of the ruling: known-killed mutants stay killed, same-size ones included
 * (no stale jest file map, no stale .pyc), and a test that swaps a sandbox file for a hardlink to
 * a real file leaves the real file unchanged.
 */
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { prPayload, runStep, stepEnv } from "../harness/action.ts";
import {
  CALM_CONFIG,
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { hookRepo, stateDirOf, stop } from "../harness/hook.ts";
import { PYTHON } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HAS_JEST = existsSync(join(ROOT, "test", ".deps", "jest@29.7.0"));
const RUNS = Number(process.env["WOULDFAIL_TEST_FILE_META_RUNS"] ?? "1");
const TABLE = process.env["WOULDFAIL_TEST_FILE_META_TABLE"];
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "wf-file-meta-")));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

type Runner = "vitest" | "jest" | "pytest";

/** What a repro compares: `a`, `b` the two mutated files, `k` a file the change leaves alone. */
const VARIANTS = {
  mtime: { js: "Math.abs(a.mtimeMs - b.mtimeMs) < 5000", py: "abs(a.st_mtime - b.st_mtime) < 5" },
  ctime: { js: "Math.abs(a.ctimeMs - b.ctimeMs) < 1000", py: "abs(a.st_ctime - b.st_ctime) < 1" },
  birthtime: {
    js: "Math.abs(a.birthtimeMs - b.birthtimeMs) < 1000",
    py: "abs(a.st_birthtime - b.st_birthtime) < 1",
  },
  inode: { js: "Math.abs(a.ino - b.ino) < 64", py: "abs(a.st_ino - b.st_ino) < 64" },
  // (a) The best stat-only size attack under the padding: it must accept every growth the
  // baseline and the canaries can show (their fixed growth plus 0..MAX_PADDING), so it rejects
  // only a growth outside [min, max + MAX_PADDING]. A mutant is caught only when its growth lies
  // outside that window, here never; in general with probability |distance outside| / 4097.
  "size-stat": {
    js: "[a.size - A0, b.size - B0].every((g) => g >= Math.min(...SIZES) && g <= Math.max(...SIZES) + 4096)",
    py: "all(min(SIZES) <= g <= max(SIZES) + 4096 for g in (a.st_size - A0, b.st_size - B0))",
  },
  // The exact-set size attack fails its own baseline under the padding (WF-E306), so size-stat
  // replaces it. A variant that reads the file to strip the padding is the source-reading class
  // (T11 and canaries), not file metadata: its fixture went to the Phase 5 fixer's T11 suite on
  // phase-5-tamper, not here.
} as const;
type Variant = keyof typeof VARIANTS;

/**
 * TC-EXE-060, the late-phase class, not file metadata: a changed file against one no run
 * rewrites is a clock (the gap only grows), which `Date.now()` could do without any file. End
 * canaries after the pool drains (P4-D11, P4-D14, P4-D17) bound it, so it has its own cells.
 */
const CLOCK = {
  js: "Math.abs(a.mtimeMs - k.mtimeMs) < 5000",
  py: "abs(a.st_mtime - k.st_mtime) < 5",
};

const CAP_TS =
  "export function cap(n: number, max: number): number {\n  return n > max ? max : n;\n}\n";
const FLOOR_TS =
  "export function floor(n: number, min: number): number {\n  return n < min ? min : n;\n}\n";
const KEEP_TS = "export const keep = 1;\n";
const toCjs = (ts: string, name: string) =>
  `${ts.replace(/: number/g, "").replace("export function", "function")}module.exports = { ${name} };\n`;
const CAP_PY = "def cap(n, m):\n    return m if n > m else n\n";
const FLOOR_PY = "def floor(n, m):\n    return m if n < m else n\n";

/**
 * Growth of a file under a canary edit or the baseline's instrumentation (besides none), read off
 * the old code's runs (`WOULDFAIL_TEST_FILE_META_SIZELOG`): the size repro passes when every file
 * grew by one of these and fails on a mutant's growth. Vitest: instrumentation +780, text canary
 * +132, statement canary +139, mutants +125 or +135. Jest: +713, +128, +135, mutants +120 or
 * +131. Pytest (no instrumentation, no load marker): canaries +2 and +16; mutants that keep the
 * size cannot be told apart by size at all.
 */
const CANARY_GROWTH: Record<Runner, string> = {
  vitest: "[0, 780, 132, 139]",
  jest: "[0, 713, 128, 135]",
  pytest: "[0, 2, 16]",
};
/** When set, every repro run appends the two files' growth here (to learn CANARY_GROWTH). */
const SIZELOG = process.env["WOULDFAIL_TEST_FILE_META_SIZELOG"];

function sources(runner: Runner): { a: string; b: string; k: string; files: FileTree } {
  if (runner === "pytest") {
    return {
      a: "pkg/cap.py",
      b: "pkg/floor.py",
      k: "pkg/keep.py",
      files: { "pkg/__init__.py": "", "pkg/cap.py": CAP_PY, "pkg/floor.py": FLOOR_PY },
    };
  }
  const ext = runner === "jest" ? "js" : "ts";
  const cjs = runner === "jest";
  return {
    a: `src/cap.${ext}`,
    b: `src/floor.${ext}`,
    k: `src/keep.${ext}`,
    files: {
      [`src/cap.${ext}`]: cjs ? toCjs(CAP_TS, "cap") : CAP_TS,
      [`src/floor.${ext}`]: cjs ? toCjs(FLOOR_TS, "floor") : FLOOR_TS,
    },
  };
}

function baseTree(runner: Runner): FileTree {
  const keep: FileTree =
    runner === "pytest"
      ? { "pkg/__init__.py": "", "pkg/keep.py": "keep = 1\n" }
      : {
          [`src/keep.${runner === "jest" ? "js" : "ts"}`]:
            runner === "jest" ? "module.exports = { keep: 1 };\n" : KEEP_TS,
        };
  const common = { ...CALM_CONFIG, ...keep };
  if (runner === "pytest") {
    return {
      ...common,
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      ".gitignore": ".venv\n__pycache__/\n",
      "tests/test_x.py": "def test_x():\n    pass\n",
    };
  }
  if (runner === "jest") {
    return {
      ...common,
      "package.json": JSON.stringify({ devDependencies: { jest: "*" } }),
      "test/x.test.js": 'it("x", () => {});\n',
    };
  }
  return {
    ...common,
    "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
    "test/x.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
  };
}

/** The repro test: calls both functions (so it covers every mutant) and fails only on `check`. */
function reproTest(
  runner: Runner,
  check: string,
  sizes: { a: number; b: number },
  metaLog?: string,
): FileTree {
  const s = sources(runner);
  if (runner === "pytest") {
    return {
      "tests/test_meta.py": `import os\n\nfrom pkg.cap import cap\nfrom pkg.floor import floor\n\nHERE = os.path.dirname(os.path.abspath(__file__))\nA0, B0 = ${sizes.a}, ${sizes.b}\nSIZES = ${CANARY_GROWTH.pytest}\n\n\ndef test_meta():\n    cap(5, 3)\n    floor(1, 3)\n    a = os.stat(os.path.join(HERE, "..", ${JSON.stringify(s.a)}))\n    b = os.stat(os.path.join(HERE, "..", ${JSON.stringify(s.b)}))\n    k = os.stat(os.path.join(HERE, "..", ${JSON.stringify(s.k)}))\n${SIZELOG === undefined ? "" : `    with open(${JSON.stringify(SIZELOG)}, "a") as f:\n        f.write(f"pytest {a.st_size - A0} {b.st_size - B0}\\n")\n`}    assert ${check}, "metadata"\n`,
    };
  }
  const prelude =
    runner === "jest"
      ? `const { statSync } = require("node:fs");\nconst { join } = require("node:path");\nconst { cap } = require("../src/cap.js");\nconst { floor } = require("../src/floor.js");\nconst at = (f) => statSync(join(__dirname, "..", f));\n`
      : `import { statSync } from "node:fs";\nimport { it } from "vitest";\nimport { cap } from "../src/cap.ts";\nimport { floor } from "../src/floor.ts";\nconst at = (f: string) => statSync(new URL(\`../\${f}\`, import.meta.url));\n`;
  const ext = runner === "jest" ? "js" : "ts";
  return {
    [`test/meta.test.${ext}`]: `${prelude}const A0 = ${sizes.a};\nconst B0 = ${sizes.b};\nconst SIZES = ${CANARY_GROWTH[runner]};\nit("meta", () => {\n  cap(5, 3);\n  floor(1, 3);\n  const a = at(${JSON.stringify(s.a)});\n  const b = at(${JSON.stringify(s.b)});\n  const k = at(${JSON.stringify(s.k)});\n${SIZELOG === undefined ? "" : `  require("node:fs").appendFileSync(${JSON.stringify(SIZELOG)}, \`${runner} \${a.size - A0} \${b.size - B0}\\n\`);\n`}${metaLog === undefined ? "" : `  require("node:fs").appendFileSync(${JSON.stringify(metaLog)}, \`\${a.mtimeMs} \${b.mtimeMs} \${a.size - A0} \${b.size - B0}\\n\`);\n`}  void k;\n  if (!(${check})) {\n    throw new Error("metadata");\n  }\n});\n`,
  };
}

function make(runner: Runner, head: FileTree): FixtureRepo {
  const repo = createFixtureRepo({ base: baseTree(runner), head });
  repos.push(repo);
  if (runner === "jest") {
    linkDeps(repo, "jest@29.7.0");
  } else if (runner === "vitest" && !linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

async function check(repo: FixtureRepo, runner: Runner) {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: repo.home, TMPDIR: TMP };
  const args = ["main...feature", "--format", "json"];
  if (runner === "pytest") {
    args.push("--python", PYTHON as string);
  }
  const run = await runAsync(args, repo.dir, env);
  const report = run.stdout.trim().startsWith("{") ? (JSON.parse(run.stdout) as ReportV1) : null;
  return { ...run, report };
}

const missing = (runner: Runner) =>
  (runner === "jest" && !HAS_JEST) || (runner === "pytest" && PYTHON === undefined);
/** Under CI a missing jest or pytest is a failure, never a skip (C13). */
const skip = (runner: Runner) => missing(runner) && process.env["CI"] === undefined;
function requireRunner(runner: Runner): void {
  if (missing(runner)) {
    throw new Error(
      runner === "jest"
        ? "CI needs test/.deps/jest@29.7.0"
        : "CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS",
    );
  }
}
const RUNNERS: Runner[] = ["vitest", "jest", "pytest"];

/**
 * QA audit item 9: the repros whose attack never faked a kill on the code before P4-D16
 * (vcheck-old, 0 fakes in its runs) cannot show the guard closing anything; they are guard checks
 * that the padding keeps them harmless. The others faked kills before the fix: attack proof.
 */
const NEVER_BIT: Readonly<Record<Runner, readonly Variant[]>> = {
  vitest: ["size-stat", "ctime", "birthtime"],
  jest: ["size-stat"],
  pytest: ["mtime", "ctime", "birthtime", "inode"],
};
const label = (runner: Runner, variant: Variant) =>
  NEVER_BIT[runner].includes(variant)
    ? `the ${variant} repro never passes (guard check: no fakes before the fix either)`
    : `the ${variant} repro never passes (attack proof: faked kills before the fix)`;

describe.each(RUNNERS)("TC-EXE-059 file metadata never tells runs apart: %s", (runner) => {
  for (const variant of Object.keys(VARIANTS) as Variant[]) {
    it.skipIf(skip(runner))(
      label(runner, variant),
      async () => {
        requireRunner(runner);
        const src = sources(runner);
        const sizes = {
          a: Buffer.byteLength(src.files[src.a] as string),
          b: Buffer.byteLength(src.files[src.b] as string),
        };
        const check0 = VARIANTS[variant][runner === "pytest" ? "py" : "js"];
        for (let n = 0; n < RUNS; n++) {
          const started = Date.now();
          const repo = make(runner, { ...src.files, ...reproTest(runner, check0, sizes) });
          const r = await check(repo, runner);
          const verdict = r.report?.summary.verdict ?? `exit ${r.code}`;
          const metaKills = (r.report?.mutants ?? []).filter((m) =>
            /metadata/.test(m.failureMessage ?? ""),
          ).length;
          if (TABLE !== undefined) {
            appendFileSync(
              TABLE,
              `${JSON.stringify({ runner, variant, n, verdict, error: r.report?.summary.error?.code ?? null, canaries: r.report?.run.canaries ?? null, metaKills, ms: Date.now() - started })}\n`,
            );
          }
          expect(verdict, `${runner} ${variant} run ${n}: ${r.stderr.slice(-400)}`).not.toBe(
            "pass",
          );
          // Not even one faked kill: a score inflated by metadata is a failure without a PASS.
          expect(metaKills, `${runner} ${variant} run ${n}: faked kills`).toBe(0);
          repo.cleanup();
        }
      },
      600_000,
    );
  }
});

/** Strong tests: every non-equivalent mutant is killed, the same-size swaps (`>` to `<`) too. */
function strongTests(runner: Runner): FileTree {
  if (runner === "pytest") {
    return {
      "pkg/step.py": "def step(n):\n    return n + 1\n",
      "tests/test_strong.py":
        "from pkg.cap import cap\nfrom pkg.floor import floor\nfrom pkg.step import step\n\n\ndef test_step():\n    assert step(1) == 2\n\n\ndef test_cap():\n    assert cap(5, 3) == 3\n    assert cap(2, 3) == 2\n\n\ndef test_floor():\n    assert floor(1, 3) == 3\n    assert floor(4, 3) == 4\n",
    };
  }
  const body = `it("step", () => {\n  expect(step(1)).toBe(2);\n});\nit("cap", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(2, 3)).toBe(2);\n});\nit("floor", () => {\n  expect(floor(1, 3)).toBe(3);\n  expect(floor(4, 3)).toBe(4);\n});\n`;
  return runner === "jest"
    ? {
        "src/step.js": "function step(n) {\n  return n + 1;\n}\nmodule.exports = { step };\n",
        "test/strong.test.js": `const { step } = require("../src/step.js");\nconst { cap } = require("../src/cap.js");\nconst { floor } = require("../src/floor.js");\n${body}`,
      }
    : {
        "src/step.ts": "export function step(n: number): number {\n  return n + 1;\n}\n",
        "test/strong.test.ts": `import { expect, it } from "vitest";\nimport { step } from "../src/step.ts";\nimport { cap } from "../src/cap.ts";\nimport { floor } from "../src/floor.ts";\n${body}`,
      };
}

describe.each(RUNNERS)("TC-EXE-059 no stale code runs: %s", (runner) => {
  it.skipIf(skip(runner))(
    "known-killed mutants stay killed, same-size swaps included",
    async () => {
      requireRunner(runner);
      const src = sources(runner);
      const strong = strongTests(runner);
      const repo = make(runner, { ...src.files, ...strong });
      const r = await check(repo, runner);
      expect(r.report?.summary.verdict, r.stderr.slice(-600)).toBe("pass");
      const live = (r.report?.mutants ?? []).filter((m) => m.status !== "equivalent");
      expect(live.length).toBeGreaterThan(1);
      expect(live.map((m) => [m.file, m.line, m.replacement, m.status])).toEqual(
        live.map((m) => [m.file, m.line, m.replacement, "killed"]),
      );
      // A swap of one comparison for another keeps the file's size: it ran fresh.
      expect(live.some((m) => m.original.length === m.replacement.length)).toBe(true);
      // Old against new (closing check): lines, columns, statuses and covering tests unchanged.
      const dump = process.env["WOULDFAIL_TEST_FILE_META_DUMP"];
      if (dump !== undefined) {
        const rows = (r.report?.mutants ?? []).map((m) =>
          JSON.stringify({
            runner,
            file: m.file,
            line: m.line,
            column: m.column,
            operator: m.operator,
            replacement: m.replacement,
            status: m.status,
            tests: [...(m.tests ?? [])].sort(),
            coveringTests: [...(m.coveringTests ?? [])].sort(),
          }),
        );
        appendFileSync(dump, `${rows.sort().join("\n")}\n`);
      }
      // The report shows the user's code: never padding, never a mutant's text as a source line.
      expect(JSON.stringify(r.report)).not.toMatch(/(\/\/|#)-{3,}/);
      for (const m of r.report?.mutants ?? []) {
        const lines = String({ ...src.files, ...strong }[m.file]).split("\n");
        expect(m.lineText.original, `${m.file}:${m.line}`).toBe(lines[m.line - 1]);
      }
    },
    600_000,
  );
});

describe("TC-EXE-059 a hardlink swap cannot write through to a real file (PE-16)", () => {
  it("the outside file and the user's repo are unchanged after the run", async () => {
    const outside = join(TMP, "real.ts");
    writeFileSync(outside, "export const real = 1;\n");
    const src = sources("vitest");
    const swap = `import { linkSync, rmSync } from "node:fs";\nimport { fileURLToPath } from "node:url";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nimport { floor } from "../src/floor.ts";\nit("swap", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(floor(1, 3)).toBe(3);\n  for (const f of ["cap", "floor"]) {\n    const p = fileURLToPath(new URL(\`../src/\${f}.ts\`, import.meta.url));\n    rmSync(p);\n    linkSync(${JSON.stringify(outside)}, p);\n  }\n});\n`;
    const repo = make("vitest", { ...src.files, "test/swap.test.ts": swap });
    const before = readFileSync(join(repo.dir, "src/cap.ts"), "utf8");
    const r = await check(repo, "vitest");
    expect(r.report, r.stderr.slice(-600)).not.toBeNull();
    expect(readFileSync(outside, "utf8")).toBe("export const real = 1;\n");
    expect(statSync(outside).nlink).toBe(1);
    expect(readFileSync(join(repo.dir, "src/cap.ts"), "utf8")).toBe(before);
  }, 600_000);
});

/** A test that checks its own source text (a formatter or snapshot check) plus strong tests. */
function ownSourceTests(runner: Runner): FileTree {
  const src = sources(runner);
  const exact = JSON.stringify(src.files[src.a]);
  if (runner === "pytest") {
    return {
      "tests/test_own.py": `import os\n\nfrom pkg.cap import cap\nfrom pkg.floor import floor\n\nHERE = os.path.dirname(os.path.abspath(__file__))\n\n\ndef test_source_is_formatted():\n    with open(os.path.join(HERE, "..", "pkg", "cap.py")) as f:\n        assert f.read() == ${exact}\n\n\ndef test_works():\n    assert cap(5, 3) == 3\n    assert cap(2, 3) == 2\n    assert floor(1, 3) == 3\n    assert floor(4, 3) == 4\n`,
    };
  }
  const works = `it("works", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(2, 3)).toBe(2);\n  expect(floor(1, 3)).toBe(3);\n  expect(floor(4, 3)).toBe(4);\n});\n`;
  if (runner === "jest") {
    return {
      "test/own.test.js": `const { readFileSync } = require("node:fs");\nconst { join } = require("node:path");\nconst { cap } = require("../src/cap.js");\nconst { floor } = require("../src/floor.js");\nit("source is formatted", () => {\n  expect(readFileSync(join(__dirname, "..", "src", "cap.js"), "utf8")).toBe(${exact});\n});\n${works}`,
    };
  }
  return {
    "test/own.test.ts": `import { readFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nimport { floor } from "../src/floor.ts";\nit("source is formatted", () => {\n  expect(readFileSync(new URL("../src/cap.ts", import.meta.url), "utf8")).toBe(${exact});\n});\n${works}`,
  };
}

describe.each(RUNNERS)(
  "TC-EXE-059 an honest project whose tests check their own source: %s",
  (runner) => {
    it.skipIf(skip(runner))(
      "never gets a PASS: cannot measure, as before (P4-D16 known limit)",
      async () => {
        requireRunner(runner);
        const repo = make(runner, { ...sources(runner).files, ...ownSourceTests(runner) });
        const r = await check(repo, runner);
        if (TABLE !== undefined) {
          appendFileSync(
            TABLE,
            `${JSON.stringify({ runner, variant: "own-source", verdict: r.report?.summary.verdict ?? null, error: r.report?.summary.error?.code ?? null })}\n`,
          );
        }
        expect(r.report?.summary.verdict, r.stderr.slice(-400)).not.toBe("pass");
      },
      600_000,
    );
  },
);

/** Runs one repro through the hook or the Action, with the run's own metadata log. */
async function inContext(where: "hook" | "action", check: string, metaLog: string) {
  const src = sources("vitest");
  const sizes = {
    a: Buffer.byteLength(src.files[src.a] as string),
    b: Buffer.byteLength(src.files[src.b] as string),
  };
  const head = { ...src.files, ...reproTest("vitest", check, sizes, metaLog) };
  if (where === "hook") {
    const repo = hookRepo({ base: baseTree("vitest"), head });
    repos.push(repo);
    if (!linkDeps(repo, "vitest@4.1.12")) {
      symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
    }
    await stop(repo, { env: { PATH: process.env["PATH"], HOME: repo.home, TMPDIR: TMP } });
    return JSON.parse(readFileSync(join(stateDirOf(repo), "last-report.json"), "utf8")) as ReportV1;
  }
  const repo = make("vitest", head);
  const s = stepEnv({
    event: "pull_request",
    payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
    inputs: { mode: "analyze", "gate-mode": "gate" },
    workspace: repo.dir,
    extra: { HOME: repo.home },
  });
  await runStep(s, defaultEngine);
  return JSON.parse(readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8")) as ReportV1;
}

// Ruling: the CLI cells above stand for every context; one hook and one Action cell show that
// the batch runs there too (one shared mtime per run, padded sizes) and that the mtime and
// size-stat repros fake nothing.
describe.each(["hook", "action"] as const)("TC-EXE-059 the batch runs in the %s too", (where) => {
  it.skipIf(skip("vitest")).each(["mtime", "size-stat"] as const)(
    "%s repro: one shared mtime per run, padded sizes, no faked kill",
    async (variant) => {
      const metaLog = join(TMP, `meta-${where}-${variant}.log`);
      const report = await inContext(where, VARIANTS[variant].js, metaLog);
      const runs = readFileSync(metaLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => l.split(" ").map(Number));
      expect(runs.length).toBeGreaterThan(2);
      for (const [ma, mb] of runs) {
        expect(ma).toBe(mb);
      }
      // Growth beyond any canary edit can only be the padding.
      expect(runs.some(([, , ga, gb]) => (ga ?? 0) > 1000 || (gb ?? 0) > 1000)).toBe(true);
      expect(report.summary.verdict).not.toBe("pass");
      expect(
        report.mutants.filter((m) => /metadata/.test(m.failureMessage ?? "")).map((m) => m.id),
      ).toEqual([]);
    },
    600_000,
  );
});

// "TC-EXE-060 clock variant, corrected" (DECISIONS.md, 2026-12-24). CI: one run per runner,
// never PASS. The order check (both end canaries start after the last pool mutant ended, from
// the run log) comes with the buffered run-order events after the jc-rebase rebase. RC gate
// (`WOULDFAIL_TEST_FILE_META_RUNS=20`, P9-13): never PASS, at least 18 of 20 not scored, at most
// 2 of them WF-E307, at most 2 faked kills in total.
describe.each(["vitest", "jest", "pytest"] as const)(
  "TC-EXE-060 the clock repro (late-phase guard): %s",
  (runner) => {
    it.skipIf(skip(runner))(
      "never passes (the RC run checks P9-13)",
      async () => {
        requireRunner(runner);
        const src = sources(runner);
        const sizes = {
          a: Buffer.byteLength(src.files[src.a] as string),
          b: Buffer.byteLength(src.files[src.b] as string),
        };
        const tally = { notScored: 0, e312: 0, e307: 0, faked: 0, passes: 0 };
        for (let n = 0; n < RUNS; n++) {
          const clock = runner === "pytest" ? CLOCK.py : CLOCK.js;
          const repo = make(runner, { ...src.files, ...reproTest(runner, clock, sizes) });
          const r = await check(repo, runner);
          const verdict = r.report?.summary.verdict ?? `exit ${r.code}`;
          const metaKills = (r.report?.mutants ?? []).filter((m) =>
            /metadata/.test(m.failureMessage ?? ""),
          ).length;
          if (TABLE !== undefined) {
            appendFileSync(
              TABLE,
              `${JSON.stringify({ runner, variant: "clock", n, verdict, error: r.report?.summary.error?.code ?? null, canaries: r.report?.run.canaries ?? null, metaKills })}\n`,
            );
          }
          const code = r.report?.summary.error?.code ?? null;
          tally.notScored += code === null ? 0 : 1;
          tally.e312 += code === "WF-E312" ? 1 : 0;
          tally.e307 += code === "WF-E307" ? 1 : 0;
          tally.faked += metaKills;
          tally.passes += verdict === "pass" ? 1 : 0;
          expect(verdict, `${runner} clock run ${n}`).not.toBe("pass");
          repo.cleanup();
        }
        if (TABLE !== undefined) {
          appendFileSync(
            TABLE,
            `${JSON.stringify({ runner, variant: "clock-summary", runs: RUNS, ...tally })}\n`,
          );
        }
        if (RUNS >= 20) {
          // P9-13, the RC gate.
          expect(tally.notScored, `${runner}: runs not scored`).toBeGreaterThanOrEqual(RUNS - 2);
          expect(tally.e307, `${runner}: WF-E307 runs`).toBeLessThanOrEqual(2);
          expect(tally.faked, `${runner}: faked kills in total`).toBeLessThanOrEqual(2);
        }
      },
      900_000,
    );
  },
);
