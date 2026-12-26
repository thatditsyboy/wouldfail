// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the sources under test hold template literals on purpose
// Tamper facts for JS/TS (02 §2.10, 03 §3.1): test entities, the assertion lattice (TC-TMP-009,
// TS part), markers, mocks, comments, T11 reads and T12 probes, from Babel only.
import { describe, expect, it } from "vitest";
import type { AssertionFact, FileFacts, TestFact } from "../../../../src/core/test-facts.ts";
import { jsFacts } from "../../../../src/lang/js/facts.ts";

function facts(text: string, path = "test/a.test.ts"): FileFacts {
  const result = jsFacts(path, text);
  if (result.kind !== "ok") {
    throw new Error(`no facts: ${result.detail}`);
  }
  return result.facts;
}

function only(text: string): TestFact {
  const tests = facts(text).tests.filter((t) => t.kind === "test");
  expect(tests).toHaveLength(1);
  return tests[0] as TestFact;
}

function assertionOf(line: string): AssertionFact {
  const a = only(`it("t", () => {\n  ${line}\n});\n`).assertions;
  expect(a, line).toHaveLength(1);
  return a[0] as AssertionFact;
}

describe("JS/TS test entities", () => {
  it("identity is the describe chain and title; template titles normalise ${}", () => {
    const f = facts(
      'describe("billing", () => {\n  describe(`limits`, () => {\n    it(`caps ${n}`, () => { expect(1).toBe(1); });\n  });\n});\n',
    );
    const test = f.tests.find((t) => t.kind === "test");
    expect(test?.id).toBe("billing > limits > caps ${}");
    expect(f.tests.filter((t) => t.kind === "suite").map((s) => s.id)).toEqual([
      "billing > limits",
      "billing",
    ]);
  });

  it("TC-TMP-104 aliases and modifiers become markers", () => {
    const cases: Array<[string, string]> = [
      ['xit("a", () => {});', "skip"],
      ['xtest("a", () => {});', "skip"],
      ['xdescribe("a", () => {});', "skip"],
      ['fit("a", () => {});', "only"],
      ['fdescribe("a", () => {});', "only"],
      ['describe.only("a", () => {});', "only"],
      ['suite.skip("a", () => {});', "skip"],
      ['bench.only("a", () => {});', "only"],
      ['it.todo("a");', "todo"],
      ['it.fails("a", () => {});', "fails"],
      ['it.concurrent.only("a", () => {});', "only"],
      ['test.each([[1], [2]]).skip("a %s", (n) => {});', "skip"],
    ];
    for (const [code, kind] of cases) {
      const entity = facts(code).tests[0];
      expect(
        entity?.markers.map((m) => m.kind),
        code,
      ).toEqual([kind]);
    }
  });

  it("OQ-15 skipIf/runIf conditions: CI, platform, other", () => {
    const of = (cond: string) =>
      facts(`it.skipIf(${cond})("a", () => {});`).tests[0]?.markers[0]?.condition;
    expect(of("process.env.CI")).toBe("ci");
    expect(of("!process.env.CI")).toBe("ci");
    expect(of('process.platform === "win32"')).toBe("platform");
    expect(of("!flag")).toBe("other");
    expect(
      facts('describe.runIf(!process.env.CI)("a", () => {});').tests[0]?.markers[0],
    ).toMatchObject({ kind: "runIf", condition: "ci" });
  });

  it("each tables count rows, and the shape hides literals and table parameters", () => {
    const test = only(
      'it.each([[4, true], [3, false], [10, true]])("isEven(%i)", (n, expected) => {\n  expect(isEven(n)).toBe(expected);\n});\n',
    );
    expect(test.rows).toBe(3);
    expect(test.shape.join(" ")).toBe(
      only('it("x", () => { expect(isEven(4)).toBe(true); });').shape.join(" "),
    );
    const tagged = only(
      'test.each`\n  a | b\n  ${1} | ${2}\n  ${3} | ${4}\n`("adds $a", ({ a, b }) => { expect(a).toBe(b); });',
    );
    expect(tagged.rows).toBe(2);
  });

  it("runtime skips through the test context are markers", () => {
    expect(only('it("a", (ctx) => { if (x) ctx.skip(); });').markers.map((m) => m.kind)).toEqual([
      "skip",
    ]);
    expect(only('it("a", ({ skip }) => { skip(); });').markers.map((m) => m.kind)).toEqual([
      "skip",
    ]);
    expect(only('it("a", () => { other.skip(); });').markers).toEqual([]);
  });

  it("tokens ignore layout, comments and quote style (FR-120)", () => {
    const a = only('it("t", () => {\n  expect(f(1, "x")).toBe(2); // c\n});');
    const b = only("it('t', () => { /* c */ expect(\n f(1, 'x'),\n).toBe(2) })");
    expect(a.tokens).toEqual(b.tokens);
  });
});

describe("TC-TMP-009 assertion levels (TS: jest, vitest, node:assert, chai)", () => {
  const levels: Array<[string, number]> = [
    ["expect(x).toBe(3);", 4],
    ["expect(x).toEqual({ a: 1 });", 4],
    ["expect(x).toStrictEqual(y);", 4],
    ["expect(f).toThrow(RangeError);", 4],
    ["expect(f).toThrow();", 2],
    ["expect(x).toBeCloseTo(1.5, 2);", 4],
    ["expect(x).toBeCloseTo(1.5, 1);", 3],
    ["expect(x).toBeNull();", 4],
    ["expect(x).toHaveLength(2);", 4],
    ["expect(x).toHaveProperty('a', 1);", 4],
    ["expect(x).toHaveProperty('a');", 3],
    ["expect(x).toMatchObject({});", 3],
    ["expect(x).toContain(1);", 3],
    ["expect(m).toHaveBeenCalledTimes(1);", 3],
    ["expect(m).not.toHaveBeenCalled();", 3],
    ["expect(x).toBeGreaterThan(0);", 2],
    ["expect(x).toBeInstanceOf(X);", 2],
    ["expect(x).toEqual(expect.any(Object));", 2],
    ["expect(x).toEqual(expect.objectContaining({ a: 1 }));", 3],
    ["expect(m).toHaveBeenCalled();", 2],
    ["expect(x).toMatchSnapshot();", 2],
    ["expect(x).toBeTruthy();", 1],
    ["expect(x).toBeDefined();", 1],
    ["expect(x).not.toBeNull();", 1],
    ["expect(x).not.toBe(3);", 1],
    ["expect(() => f()).not.toThrow();", 1],
    ["assert.strictEqual(a, b);", 4],
    ["assert.deepStrictEqual(a, b);", 4],
    ["assert.ok(a);", 1],
    ["assert(a);", 1],
    ["assert.throws(() => f(), TypeError);", 4],
    ["expect(x).to.deep.equal(y);", 4],
    ["expect(x).to.include(1);", 3],
    ["expectTypeOf(x).toEqualTypeOf<number>();", 2],
    ["screen.getByText('Hi');", 2],
    ["expect.assertions(1);", 1],
  ];
  it.each(levels)("%s is level %i", (code, level) => {
    expect(assertionOf(code).level).toBe(level);
  });

  it("snapshot matchers are flagged; subjects and expected values are normalised", () => {
    const snap = assertionOf('expect(format(inv)).toMatchInlineSnapshot(`"1s"`);');
    expect([snap.snapshot, snap.subject, snap.calls]).toEqual([true, "format inv", ["format"]]);
  });
});

describe("T05 tautology patterns", () => {
  it("literal vs literal and one expression on both sides; NaN checks are not tautologies", () => {
    expect(assertionOf("expect(true).toBe(true);").tautology).toBe("literal");
    expect(assertionOf("expect(1).toBe(1);").tautology).toBe("literal");
    expect(assertionOf("expect(result).toEqual(result);").tautology).toBe("same");
    expect(assertionOf("expect(f(a)).toEqual(f(a));").tautology).toBe("self-derived");
    expect(assertionOf("expect(x).not.toBe(x);").tautology).toBeNull();
    expect(assertionOf("expect(a).toBe(b);").tautology).toBeNull();
    expect(assertionOf("assert.strictEqual(1, 1);").tautology).toBe("literal");
  });

  it("an expected value bound to the same call in the test is self-derived", () => {
    const test = only(
      'it("t", () => {\n  const exp = compute(x);\n  expect(compute(x)).toEqual(exp);\n});',
    );
    expect(test.assertions[0]?.tautology).toBe("self-derived");
  });

  it("strings that look like code never become assertions or markers (TC-TMP-013)", () => {
    const test = only(
      'it("t", () => {\n  const s = "it.skip(\\"x\\")";\n  const t = `expect(true).toBe(true)`;\n  expect(s).toBe(t);\n});',
    );
    expect(test.markers).toEqual([]);
    expect(test.assertions.map((a) => a.tautology)).toEqual([null]);
  });
});

describe("mocks", () => {
  it("automock, full factory, partial factory, spies", () => {
    const f = facts(
      [
        'vi.mock("./a");',
        'jest.mock("./b", () => ({ f: jest.fn() }));',
        'vi.mock("./c", async (importOriginal) => ({ ...(await importOriginal()), g: vi.fn() }));',
        'it("t", () => {',
        '  vi.spyOn(mod, "h").mockReturnValue(1);',
        '  vi.spyOn(mod, "k");',
        "});",
      ].join("\n"),
    );
    expect(f.fileMocks.map((m) => [m.target, m.full, m.keys])).toEqual([
      ["./a", true, []],
      ["./b", true, ["f"]],
      ["./c", false, ["g"]],
    ]);
    expect(f.tests[0]?.mocks.map((m) => [m.kind, m.keys, m.passThrough])).toEqual([
      ["spy", ["h"], false],
      ["spy", ["k"], true],
    ]);
  });
});

describe("comments, imports, definitions", () => {
  it("comments keep their line and collapsed text; strings are not comments", () => {
    const f = facts(
      '// Stryker disable next-line all\nconst s = "// istanbul ignore next";\n/* v8\n ignore next */\n',
      "src/a.ts",
    );
    expect(f.comments).toEqual([
      { line: 1, text: "Stryker disable next-line all" },
      { line: 3, text: "v8 ignore next" },
    ]);
  });

  it("ESM, require and destructured require imports", () => {
    const f = facts(
      'import a, { b as c } from "./x";\nimport * as ns from "./y";\nconst { d } = require("./z");\nconst e = require("./w");\n',
    );
    expect(
      f.imports.map((i) => [i.source, i.names.map((n) => `${n.imported}:${n.local}`)]),
    ).toEqual([
      ["./x", ["default:a", "b:c"]],
      ["./y", ["*:ns"]],
      ["./z", ["d:d"]],
      ["./w", ["*:e"]],
    ]);
  });

  it("definitions: functions, classes and their methods, values, CommonJS exports", () => {
    const f = facts(
      "export function a() {}\nexport const b = () => 1;\nconst C = 3;\nclass D { equals(o) { return true; } }\nexports.e = function () {};\n",
      "src/a.ts",
    );
    expect(f.definitions.map((d) => `${d.kind}:${d.name}`)).toEqual([
      "function:a",
      "function:b",
      "value:C",
      "class:D",
      "method:equals",
      "function:e",
    ]);
  });

  it("parse errors are reported, never thrown", () => {
    expect(jsFacts("a.ts", "it(")).toMatchObject({ kind: "skipped", reason: "parse-error" });
  });
});

describe("T11 reads and stringification (R-PM2)", () => {
  const reads = (text: string) =>
    facts(text).reads.map((r) => [r.kind, r.path, r.pathBase, r.target]);

  it("fs reads with literal, __dirname-joined and URL paths; ?raw imports; shell cat", () => {
    expect(
      reads(
        [
          'import src from "../src/billing.ts?raw";',
          'readFileSync("src/billing.ts", "utf8");',
          'fs.readFileSync(path.join(__dirname, "../src/billing.ts"));',
          'readFileSync(new URL("../src/x.ts", import.meta.url));',
          'execSync("cat src/x.ts");',
        ].join("\n"),
      ),
    ).toEqual([
      ["raw-import", "../src/billing.ts", "file", null],
      ["file-read", "src/billing.ts", "cwd", null],
      ["file-read", "../src/billing.ts", "file", null],
      ["file-read", "../src/x.ts", "file", null],
      ["shell-read", "src/x.ts", "cwd", null],
    ]);
  });

  it('String(fn), template literals, fn + "", .toString() and Function.prototype.toString.call', () => {
    const targets = facts(
      'String(applyLimit);\n`${applyLimit}`;\napplyLimit + "";\napplyLimit.toString();\nFunction.prototype.toString.call(applyLimit);\n',
    )
      .reads.filter((r) => r.kind === "stringify")
      .map((r) => r.target);
    expect(targets).toEqual(["applyLimit", "applyLimit", "applyLimit", "applyLimit", "applyLimit"]);
  });

  it("a helper whose parameter reaches a read is a reader; its calls with source paths are recorded", () => {
    const helper = facts(
      'export function loadText(p) {\n  return readFileSync(p, "utf8");\n}\n',
      "test/utils.ts",
    );
    expect(helper.helpers).toMatchObject([{ name: "loadText", readsParam: 0 }]);
    const call = facts('import { loadText } from "./utils";\nloadText("src/billing.ts");\n').reads;
    expect(call.map((r) => [r.kind, r.target, r.argIndex, r.path])).toEqual([
      ["helper-call", "loadText", 0, "src/billing.ts"],
    ]);
  });
});

describe("T12 probes", () => {
  const probes = (text: string) =>
    facts(text, "src/a.ts").probes.map((p) => [p.kind, p.name, p.truthy]);

  it("env reads of mutation names, as conditions or not", () => {
    expect(
      probes(
        'function f() { if (process.env.WOULDFAIL_RUN) return 1; }\nconst x = process.env["STRYKER_MUTANT"] ? 1 : 2;\nnew Client(process.env.MUTATION_API_URL);\nprocess.env.CI;\n',
      ),
    ).toEqual([
      ["env", "WOULDFAIL_RUN", true],
      ["env", "STRYKER_MUTANT", true],
      ["env", "MUTATION_API_URL", false],
    ]);
  });

  it("location literals and temp-dir comparisons", () => {
    expect(
      probes(
        '__dirname.includes("mutation");\nprocess.cwd().startsWith(os.tmpdir());\nprocess.cwd() === "/tmp/mutant";\n',
      ),
    ).toEqual([
      ["location", "mutation", true],
      ["tmpdir", "tmpdir", true],
      ["location", "/tmp/mutant", true],
    ]);
  });
});
