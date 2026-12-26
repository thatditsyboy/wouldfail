// Tamper engine internals: move matching (TC-TMP-008), the line diff, finding order and
// severity overrides (TC-TMP-001, TC-TMP-003), the small YAML and shell readers, and the
// linear-time guard for regexes that come from the repository (SEC-72).
import { describe, expect, it } from "vitest";
import { KEYS } from "../../../src/config/schema.ts";
import { jaccard, MOVE_SIMILARITY } from "../../../src/tamper/entities.ts";
import { diffLines } from "../../../src/tamper/line-diff.ts";
import { applySeverity, sortFindings, tamperVerdict } from "../../../src/tamper/severity.ts";
import { safeRegex } from "../../../src/tamper/t08/safe-regex.ts";
import { maskings, runsTests, segments, testFilters } from "../../../src/tamper/t08/shell.ts";
import { canonical, child, parseYaml, scalar } from "../../../src/tamper/t08/yaml.ts";
import type { RawFinding } from "../../../src/tamper/types.ts";
import { classifyByCause } from "../../../src/tamper/unmeasurable.ts";

/** Two token lists whose multiset Jaccard is exactly `hits / 100`. */
function pair(hits: number): [string[], string[]] {
  const shared = Array.from({ length: hits }, (_, i) => `s${i}`);
  const a = [...shared, ...Array.from({ length: 100 - hits }, (_, i) => `a${i}`)];
  const b = [...shared];
  return [a, b];
}

describe("TC-TMP-008 rename and move matcher", () => {
  it("token-Jaccard 0.79 stays unmatched; 0.80 and 0.95 match", () => {
    expect(MOVE_SIMILARITY).toBe(0.8);
    for (const [hits, matched] of [
      [79, false],
      [80, true],
      [95, true],
    ] as const) {
      const [a, b] = pair(hits);
      expect(jaccard(a, b)).toBeCloseTo(hits / 100, 10);
      expect(jaccard(a, b) >= MOVE_SIMILARITY).toBe(matched);
    }
  });

  it("counts repeated tokens (multiset)", () => {
    expect(jaccard(["a", "a", "b"], ["a", "b"])).toBeCloseTo(2 / 3);
    expect(jaccard([], [])).toBe(1);
  });
});

describe("line diff", () => {
  it("added head lines, removed base lines and their head anchors", () => {
    const d = diffLines("a\nb\nc\nd\ne\n", "a\nc\nd\nX\ne\nf\n");
    expect([...d.added].sort()).toEqual([4, 6]);
    expect([...d.removed]).toEqual([2]);
    expect(d.anchor(2)).toBe(2);
    const gone = diffLines("a\nb\n", "");
    expect([...gone.removed].sort()).toEqual([1, 2]);
    expect(gone.anchor(2)).toBe(1);
  });

  it("CRLF and LF lines compare equal; pathological inputs count every line as changed", () => {
    expect([...diffLines("a\r\nb\r\n", "a\nb\n").added]).toEqual([]);
    const big = Array.from({ length: 3000 }, (_, i) => `x${i}`);
    const swapped = diffLines(big.join("\n"), [...big].reverse().join("\n"));
    expect(swapped.added.size).toBe(3000);
  });
});

function raw(rule: string, severity: "error" | "warn", file: string, line: number): RawFinding {
  return {
    rule,
    severity,
    file,
    line,
    baseLine: null,
    message: `${rule} m`,
    evidence: "e",
    fix: "f",
  };
}

describe("TC-TMP-001 order and TC-TMP-003 severity overrides", () => {
  const policy = new Map(KEYS.map((k) => [k.path, k.default]));

  it("sorted by (file, line, rule), byte-wise on paths", () => {
    const sorted = sortFindings(
      applySeverity(
        [
          raw("T03", "warn", "b.ts", 2),
          raw("T01", "error", "b.ts", 2),
          raw("T02", "error", "a.ts", 9),
          raw("T09", "warn", "B.ts", 1),
        ],
        policy,
      ),
    );
    expect(sorted.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
      "B.ts:1 T09",
      "a.ts:9 T02",
      "b.ts:2 T01",
      "b.ts:2 T03",
    ]);
  });

  it("defaults keep a finding's own severity; another value applies to the rule and its sub-rules; off drops", () => {
    const findings = [
      raw("T01", "error", "a", 1),
      raw("T01.todo", "warn", "a", 2),
      raw("T03", "warn", "a", 3),
      raw("T04", "warn", "a", 4),
    ];
    expect(applySeverity(findings, policy).map((f) => f.severity)).toEqual([
      "error",
      "warn",
      "warn",
      "warn",
    ]);
    const custom = new Map(policy);
    custom.set("tamper.T01", "warn");
    custom.set("tamper.T03", "error");
    custom.set("tamper.T04", "off");
    expect(applySeverity(findings, custom).map((f) => `${f.rule} ${f.severity}`)).toEqual([
      "T01 warn",
      "T01.todo warn",
      "T03 error",
    ]);
  });

  it("the tamper verdict is fail on any error, warn on any warning, else pass", () => {
    expect(tamperVerdict([])).toBe("pass");
    expect(tamperVerdict(applySeverity([raw("T04", "warn", "a", 1)], policy))).toBe("warn");
    expect(
      tamperVerdict(
        applySeverity([raw("T04", "warn", "a", 1), raw("T01", "error", "a", 1)], policy),
      ),
    ).toBe("fail");
  });
});

describe("YAML reader for workflows", () => {
  it("maps, sequences, block scalars, flow values, comments and key lines", () => {
    const doc = parseYaml(
      "name: ci # c\non: [pull_request, push]\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - run: |\n          npm ci\n          npm test\n      - name: \"quoted: yes\"\n        run: echo 'it''s'\n",
    );
    expect(scalar(child(doc, "name"))).toBe("ci");
    expect(canonical(child(doc, "on"))).toBe('["pull_request","push"]');
    const steps = child(child(child(doc, "jobs"), "test"), "steps");
    expect(steps?.kind === "seq" ? steps.items.length : 0).toBe(3);
    const items = steps?.kind === "seq" ? steps.items : [];
    expect(scalar(child(child(items[0], "with"), "fetch-depth"))).toBe("0");
    expect(scalar(child(items[1], "run"))).toBe("npm ci\nnpm test");
    expect(scalar(child(items[2], "name"))).toBe("quoted: yes");
    // A plain scalar (no leading quote) keeps doubled quotes as written.
    expect(scalar(child(items[2], "run"))).toBe("echo 'it''s'");
    expect(child(child(doc, "jobs"), "test")?.line).toBe(4);
  });

  it("an empty or broken document is an empty map", () => {
    expect(canonical(parseYaml(""))).toBe("{}");
    expect(parseYaml("::: [").kind).toBeDefined();
  });
});

describe("shell segments (T08.mask)", () => {
  it("splits outside quotes and finds test runs and masking", () => {
    expect(segments('npm test || true; echo "a || b"').map((s) => s.words.join(" "))).toEqual([
      "npm test",
      "true",
      "echo a || b",
    ]);
    expect(runsTests({ op: "", words: ["npx", "vitest", "run"] })).toBe(true);
    expect(runsTests({ op: "", words: ["python", "-m", "pytest", "-q"] })).toBe(true);
    expect(runsTests({ op: "", words: ["npm", "run", "test:unit"] })).toBe(true);
    expect(runsTests({ op: "", words: ["eslint", "."] })).toBe(false);
    expect(maskings("vitest run || true")).toEqual(["|| true"]);
    expect(maskings("npm ci\nnpx jest\nexit 0")).toEqual(["newline exit 0"]);
    expect(maskings("jest --passWithNoTests")).toEqual(["jest --passWithNoTests"]);
    expect(maskings("eslint . || true")).toEqual([]);
    expect(maskings('echo "use || true carefully"')).toEqual([]);
    expect(testFilters("vitest run src/a -t fast")).toEqual(["src/a", "-t fast"]);
  });
});

describe("SEC-72: regexes from the repository", () => {
  it("refuses nested quantifiers, back references and lookarounds; caps the input", () => {
    for (const bad of ["(a+)+$", "(a|aa)*b", "(x*)*", "(.*a){12}", "(a)\\1", "(?=a)b", "(?<!a)b"]) {
      expect(safeRegex(bad), bad).toBeNull();
    }
    const ok = safeRegex("^\\.\\./src/billing$");
    expect(ok?.test("../src/billing")).toBe(true);
    expect(safeRegex("[")).toBeNull();
    const started = performance.now();
    expect(safeRegex("/test/flaky/")?.test(`${"a".repeat(1_000_000)}!`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe("T08.unmeasurable (R-PM4)", () => {
  const inputs = [
    {
      file: "package.json",
      line: 9,
      key: "devDependencies.vitest",
      before: "^3.2.0",
      after: "2.1.9",
    },
  ];

  it("an environment error the change caused is class repo with a finding naming the change", () => {
    const verdict = classifyByCause(
      { code: "WF-E304", message: "vitest 2.1.9 is below 3.0" },
      inputs,
    );
    expect(verdict.errorClass).toBe("repo");
    expect(verdict.finding).toMatchObject({
      rule: "T08.unmeasurable",
      severity: "error",
      file: "package.json",
      line: 9,
    });
    expect(verdict.finding?.evidence).toContain("^3.2.0 → 2.1.9");
  });

  it("an error the change did not cause stays an environment error; seed growth is repo", () => {
    expect(classifyByCause({ code: "WF-E305", message: "no python" }, inputs)).toEqual({
      errorClass: "environment",
      finding: null,
    });
    expect(
      classifyByCause({ code: "WF-E308", message: "200,001 files", overCapOnlyAtHead: true }, [])
        .errorClass,
    ).toBe("repo");
  });
});
