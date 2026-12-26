/**
 * TC-MUT-098 (P3B-6): ordinary code gives breaks that are valid source. A `??` chain through the
 * whole CLI (both its breaks used to be invalid, and the change passed unmeasured), and every break
 * the Python generator makes on ordinary code. The JS/TS half is test/unit/lang/js/valid-breaks.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { CALM_CONFIG, createFixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { testPythons } from "../harness/python.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

describe("a chain of ?? is measured", () => {
  const check = async (expectations: string) => {
    const repo = createFixtureRepo({
      base: {
        ...CALM_CONFIG,
        "package.json": '{"type":"module","devDependencies":{"vitest":"*"}}',
        "src/pick.ts": "export const pick = () => 1;\n",
        "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      head: {
        "src/pick.ts":
          "type E = Record<string, string | undefined>;\nexport const pick = (env: E) => env.A ?? env.B ?? env.C;\n",
        "test/pick.test.ts": `import { expect, it } from "vitest";\nimport { pick } from "../src/pick.ts";\nit("pick", () => {\n${expectations}\n});\n`,
      },
    });
    cleanups.push(repo.cleanup);
    if (!linkDeps(repo, "vitest@4.1.12")) {
      throw new Error("needs test/.deps/vitest@4.1.12: run `node scripts/test-deps.mjs`");
    }
    const env = { PATH: process.env["PATH"], HOME: repo.home };
    const run = await runAsync(["main...feature", "--format", "json"], repo.dir, env);
    const report = JSON.parse(run.stdout) as ReportV1;
    const edits = report.mutants.map((m) => `${m.status}: ${m.replacement}`).sort();
    return { report, edits, stderr: run.stderr };
  };

  it("a test of every step catches both breaks", async () => {
    const { report, edits, stderr } = await check(
      '  expect(pick({ A: "a", B: "b", C: "c" })).toBe("a");\n  expect(pick({ B: "b", C: "c" })).toBe("b");\n  expect(pick({ C: "c" })).toBe("c");',
    );
    expect(report.summary.error, stderr).toBeNull();
    expect(edits).toEqual(["killed: (env.A && env.B)", "killed: (env.A ?? env.B) &&"]);
    expect(report.summary).toMatchObject({ verdict: "pass", caught: 2, scored: 2 });
    expect(report.run.canaries.count).toBeGreaterThan(0);
  }, 120_000);

  it("a hollow test catches neither, and is told so", async () => {
    const { report, edits } = await check("  pick({});");
    expect(edits).toEqual(["survived: (env.A && env.B)", "survived: (env.A ?? env.B) &&"]);
    expect(report.summary).toMatchObject({ verdict: "warn", caught: 0, scored: 2 });
  }, 120_000);
});

/** Function bodies with the forms an operator swap could break; one tab stop per nesting level. */
const PYTHON_BODIES = [
  "return 0 < a <= b < c",
  "return a is not None and b not in c",
  "return a is b is not c",
  "return not a in b or not (a == c)",
  "if (n := len(a)) > 1 and (m := n + 1) < 3:\n\treturn n + m",
  "return (-a) ** 2 * b - -c",
  "return -a ** -b // 2 % 3",
  "return a if b else c if d else 0",
  "return [x + 1 for x in a if x > 0 and not b]",
  "return {k: v or 1 for k, v in a.items() if k == 'x' or v is None}",
  "return f'{a + 1!r:>{b * 2}} {a if b else c}'",
  "return lambda x=1 + 2: x > 1 or not a",
  "while True:\n\tif not a: break\n\ta -= 1\nelse:\n\treturn 1",
  "try:\n\ta()\nexcept (ValueError, TypeError) as e:\n\traise RuntimeError(e) from None\nfinally:\n\tb()",
  "with a() as x, b() as y:\n\treturn x @ y",
  "x = yield a + 1\nreturn x",
  "global G\nG = a or b\ndel a[0]\nreturn a[1:-1:2] + a[~b]",
  "a += 1; b -= 1; return a*b",
  "return a or(b)and(c)",
  "return 0x1F + 0o17 - 0b11 + 1_000 - 1.5e3 + 2j",
  "match a:\n\tcase {'k': [1, *r], **z} if r and z != b:\n\t\treturn True\n\tcase str() | int():\n\t\treturn False\n\tcase _:\n\t\treturn -1",
];

/** Runs the helper's own generator on files and compiles every break (`python -I`, no project). */
const COMPILE = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("helper", sys.argv[1])
helper = importlib.util.module_from_spec(spec)
sys.modules["helper"] = helper
spec.loader.exec_module(helper)
options = helper.Options(None, frozenset(helper.OPERATORS), tuple(helper.DEFAULT_SKIP_CALLS))
breaks, invalid = 0, []
for path in sys.argv[2:]:
    source, mutants, _ = helper.generate(open(path, "rb").read(), path, options, False)
    for m in mutants:
        breaks += 1
        text = helper.splice(source.data, m.start, m.end, source.encode(m.replacement))
        try:
            compile(text, path, "exec", dont_inherit=True)
        except (SyntaxError, ValueError):
            invalid.append(f"{path}: {m.operator} {m.original!r} -> {m.replacement!r}")
print(json.dumps({"breaks": breaks, "invalid": invalid}))
`;

const pythons = testPythons();
describe.skipIf(pythons.length === 0 && process.env["CI"] === undefined)("Python", () => {
  const files = () => {
    const dir = mkdtempSync(join(tmpdir(), "breaks-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const samples = PYTHON_BODIES.map((body, i) => {
      const file = join(dir, `sample_${i}.py`);
      const text = body.replaceAll("\t", "    ").replaceAll("\n", "\n    ");
      writeFileSync(file, `def f(a, b=0, c=(), d=None):\n    ${text}\n`);
      return file;
    });
    const corpus = join(ROOT, "bench", "corpus", "fixtures", "fx-pytest-py");
    const found = (readdirSync(corpus, { recursive: true }) as string[]).filter((n) =>
      n.endsWith(".py"),
    );
    return [...samples, ...found.map((name) => join(corpus, name))];
  };

  it("every break on ordinary code compiles, on every interpreter here", () => {
    if (pythons.length === 0) {
      throw new Error("CI needs a Python 3.10 or later: set WOULDFAIL_TEST_PYTHONS");
    }
    const helper = join(ROOT, "python", "wouldfail_helper.py");
    for (const python of pythons) {
      const run = spawnSync(python, ["-I", "-B", "-c", COMPILE, helper, ...files()], {
        encoding: "utf8",
      });
      expect(run.status, run.stderr).toBe(0);
      const { breaks, invalid } = JSON.parse(run.stdout) as { breaks: number; invalid: string[] };
      expect(invalid, python).toEqual([]);
      expect(breaks).toBeGreaterThan(150);
    }
  }, 60_000);
});
