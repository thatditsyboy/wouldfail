import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkChangeset } from "../../../scripts/check-changeset.mjs";
import { checkSubject } from "../../../scripts/check-commits.mjs";
import {
  ALLOW_FILE,
  badOccurrences,
  isExcluded,
  lineHash,
  OLD_NAME,
  scanText,
} from "../../../scripts/check-names.mjs";
import {
  bundleBytes,
  checkSizes,
  MAX_CLI_BYTES,
  MAX_UNPACKED_BYTES,
} from "../../../scripts/check-size.mjs";
import {
  checkBiomeRules,
  checkComments,
  checkCompilerOptions,
  fileSizeWarning,
  MAX_FILE_LINES,
  REQUIRED_COMPILER_OPTIONS,
} from "../../../scripts/check-source.mjs";
import { median, startupVerdict } from "../../../scripts/check-startup.mjs";
import { ROOT } from "../../../scripts/lib/common.mjs";
import { parseJsonc } from "../../../scripts/lib/jsonc.mjs";

describe("check-size (Q9, TC-REL-005)", () => {
  it("passes at the budget and fails above it", () => {
    expect(checkSizes({ cliBytes: MAX_CLI_BYTES, unpackedBytes: MAX_UNPACKED_BYTES })).toEqual([]);
    expect(
      checkSizes({ cliBytes: MAX_CLI_BYTES + 1, unpackedBytes: MAX_UNPACKED_BYTES + 1 }),
    ).toHaveLength(2);
  });

  it("counts the entry and every lazily loaded chunk (review m3)", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-size-"));
    try {
      mkdirSync(join(dir, "chunks"));
      writeFileSync(join(dir, "cli.mjs"), "x".repeat(10));
      writeFileSync(join(dir, "chunks", "generate-ABC.mjs"), "y".repeat(32));
      writeFileSync(join(dir, "chunks", "generate-ABC.mjs.map"), "z".repeat(1000));
      expect(bundleBytes(dir)).toBe(42);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check-startup median", () => {
  it("handles odd and even sample counts", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(() => median([])).toThrow();
  });

  it("P6-R20: a loaded host fails neither gate when only bare node got slower", () => {
    const loaded = { version: [330, 340, 350], baseline: [300, 310, 320], absolute: false };
    expect(startupVerdict(loaded).problems).toEqual([]);
    expect(startupVerdict(loaded).notes[0]).toContain("overhead 30.0 ms");
  });

  it("P6-R20: the overhead gates in CI, the absolute median only in the reference run", () => {
    const heavy = { version: [200, 210, 220], baseline: [40, 40, 40], absolute: false };
    expect(startupVerdict(heavy).problems[0]).toMatch(/overhead over bare node is 170\.0 ms/);
    const slow = { version: [130, 130, 130], baseline: [100, 100, 100], absolute: true };
    expect(startupVerdict(slow).problems).toEqual(["--version median 130.0 ms exceeds 120 ms"]);
    expect(startupVerdict({ ...slow, absolute: false }).problems).toEqual([]);
  });
});

describe("check-names (Q21, TC-REL-025)", () => {
  const competitor = `tejgokani/${OLD_NAME}`;

  it("allows only the competitor slug", () => {
    expect(badOccurrences(`see github.com/${competitor} for the other tool`)).toBe(0);
    expect(badOccurrences(`we used to be ${OLD_NAME}`)).toBe(1);
    expect(badOccurrences(`${OLD_NAME.toUpperCase()}_RUN and ${competitor}`)).toBe(1);
    expect(badOccurrences(`someone/${OLD_NAME}`)).toBe(1);
  });

  it("reports file:line and honours exact-line allowlist entries", () => {
    const text = `ok\nold name ${OLD_NAME} here\n${competitor}\n`;
    expect(scanText("a.md", text, [])).toEqual([
      { file: "a.md", line: 2, text: `old name ${OLD_NAME} here` },
    ]);
    const allow = [{ file: "a.md", sha256: lineHash(`old name ${OLD_NAME} here`), reason: "test" }];
    expect(scanText("a.md", text, allow)).toEqual([]);
    expect(scanText("b.md", text, allow)).toHaveLength(1);
  });

  it("gives bench/ no blanket exception: a harness line needs its own allowlist entry", () => {
    const line = `tejgokani) CMD=("$DEPS/.venv/bin/${OLD_NAME}" --json) ;;`;
    const file = "bench/corpus/harness/run_tool.sh";
    expect(scanText(file, line, [])).toHaveLength(1);
    const allow = [{ file, sha256: lineHash(line), reason: "test" }];
    expect(scanText(file, line, allow)).toEqual([]);
    expect(scanText(file, `${line} --extra`, allow)).toHaveLength(1);
  });

  it("allowlists every bench harness line that the repo really carries", () => {
    const allow = JSON.parse(readFileSync(join(ROOT, ALLOW_FILE), "utf8")) as {
      file: string;
      sha256: string;
      reason: string;
    }[];
    const bench = allow.filter((entry) => entry.file.startsWith("bench/"));
    expect(bench.length).toBeGreaterThan(0);
    for (const entry of bench) {
      expect(entry.reason.length, entry.file).toBeGreaterThan(10);
      const lines = readFileSync(join(ROOT, entry.file), "utf8").split(/\r?\n/);
      expect(
        lines.some((l) => lineHash(l) === entry.sha256),
        entry.file,
      ).toBe(true);
    }
  });

  it("flags the old name in a file path", () => {
    expect(scanText(`src/${OLD_NAME}.ts`, "", [])).toHaveLength(1);
  });

  it("excludes only plan/ history and the allowlist itself", () => {
    expect(isExcluded("plan/02-architecture.md")).toBe(true);
    expect(isExcluded(ALLOW_FILE)).toBe(true);
    expect(isExcluded("PLAN.md")).toBe(false);
    expect(isExcluded("docs/plan/x.md")).toBe(false);
  });
});

describe("check-source (Q1, TC-DOCS-024)", () => {
  const tsconfig = parseJsonc(readFileSync(join(ROOT, "tsconfig.json"), "utf8")) as {
    compilerOptions: Record<string, unknown>;
  };

  it("the repo tsconfig carries every 02 §5.4 flag", () => {
    expect(checkCompilerOptions(tsconfig.compilerOptions)).toEqual([]);
  });

  it.each(Object.keys(REQUIRED_COMPILER_OPTIONS))("flags a weakened %s", (key) => {
    const weakened = { ...tsconfig.compilerOptions, [key]: false };
    expect(checkCompilerOptions(weakened)).toHaveLength(1);
  });

  it("the repo biome.json keeps the required rules at error", () => {
    expect(checkBiomeRules(JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8")))).toEqual([]);
    expect(
      checkBiomeRules({ linter: { rules: { suspicious: { noExplicitAny: "warn" } } } }).length,
    ).toBeGreaterThan(1);
  });

  const repoBiome = JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8")) as {
    overrides: unknown[];
  };

  it("passes the repo biome.json overrides, which are all on the allowlist", () => {
    expect(repoBiome.overrides.length).toBeGreaterThan(0);
    expect(checkBiomeRules(repoBiome)).toEqual([]);
  });

  it.each([
    ["noExplicitAny off for src", ["src/**"], { suspicious: { noExplicitAny: "off" } }],
    ["noExplicitAny warn for one file", ["src/a.ts"], { suspicious: { noExplicitAny: "warn" } }],
    ["a whole group off", ["src/**"], { suspicious: "off" }],
    ["the object form", ["src/**"], { suspicious: { noTsIgnore: { level: "info" } } }],
    ["an allowlisted rule on other files", ["src/**"], { style: { noDefaultExport: "off" } }],
    [
      "an allowlisted rule with widened includes",
      ["vitest.config.ts", "src/**"],
      { style: { noDefaultExport: "off" } },
    ],
  ])("fails an override that lowers a required rule: %s", (_, includes, rules) => {
    const biome = {
      ...repoBiome,
      overrides: [...repoBiome.overrides, { includes, linter: { rules } }],
    };
    expect(checkBiomeRules(biome).join("\n")).toMatch(/overrides\[\d+\]/);
  });

  it("fails an override that turns the linter off", () => {
    const biome = {
      ...repoBiome,
      overrides: [{ includes: ["src/**"], linter: { enabled: false } }],
    };
    expect(checkBiomeRules(biome)).toEqual([
      "biome.json overrides[0] must not set linter.enabled to false",
    ]);
  });

  it("flags any in JSDoc types unless the line explains it", () => {
    // Built from parts so this file does not trip the scan it is testing.
    const open = "/*" + "*";
    const types = [
      "{any}",
      "{*}",
      "{any[]}",
      "{Array<any>}",
      "{Record<string, any>}",
      "{ { a: any } }",
    ];
    const tags = ["@type", "@param", "@returns", "@typedef"];
    for (const type of types) {
      for (const tag of tags) {
        const line = `${open} ${tag} ${type} x */`;
        expect(checkComments("a.mjs", line), line).toHaveLength(1);
        expect(checkComments("a.mjs", `   * ${tag} ${type} x`), line).toHaveLength(1);
      }
    }
    const fine = [
      `${open} @type {string[]} */`,
      `${open} @param {{ anyOf: string[] }} schema */`,
      `${open} @returns {Promise<unknown>} */`,
      `${open} @type {number} value * 2 */`,
      `${open} @type {any} any-ok: the vendor typings return any, narrowed below */`,
      `// prose about ${"@"}type {any} outside JSDoc`,
    ].join("\n");
    expect(checkComments("b.mjs", fine)).toEqual([]);
    expect(checkComments("c.mjs", `${open} @type {any} any-ok: */`)).toHaveLength(1);
  });

  it("warns, without failing, about a file over the soft size limit", () => {
    const at = (n: number) => Array.from({ length: n }, (_, i) => `const a${i} = ${i};`).join("\n");
    expect(fileSizeWarning("a.ts", `${at(MAX_FILE_LINES)}\n\n\n`)).toBeUndefined();
    expect(fileSizeWarning("b.ts", at(MAX_FILE_LINES + 1))).toBe(
      `warning b.ts has ${MAX_FILE_LINES + 1} non-blank lines, over the soft limit of ${MAX_FILE_LINES} (02 §5.4)`,
    );
  });

  it("flags ignore directives and unexplained suppressions, but not prose", () => {
    // Directive words are split so this test file does not trip the scan it is testing.
    const at = "@";
    const bi = ["biome", "ignore"].join("-");
    const bad = [
      `// ${at}ts-ignore`,
      `/* ${at}ts-nocheck */`,
      `// ${at}ts-expect-error`,
      `// ${bi} lint/suspicious/noExplicitAny:`,
      `// ${bi} lint/style/noDefaultExport`,
    ].join("\n");
    expect(checkComments("bad.ts", bad)).toHaveLength(5);
    const good = [
      `// ${at}ts-expect-error the fixture is wrong on purpose`,
      `// ${bi} lint/suspicious/noExplicitAny: Babel nodes are walked generically`,
      `const message = "never use ${at}ts-ignore";`,
      `// prose that mentions ${at}ts-ignore is fine`,
    ].join("\n");
    expect(checkComments("good.ts", good)).toEqual([]);
  });
});

describe("check-commits (Q13)", () => {
  it.each([
    "feat: add the run command",
    "fix(git): handle quoted paths",
    "chore!: drop Node 20",
    "build(deps): bump esbuild to 0.28.2",
  ])("accepts %s", (subject) => {
    expect(checkSubject(subject)).toEqual([]);
  });

  it.each([
    "Add the run command",
    "feat add the run command",
    "feature: add the run command",
    "feat(Git): uppercase scope",
    "feat: ends with a period.",
    "feat:missing space",
    `feat: ${"x".repeat(100)}`,
  ])("rejects %s", (subject) => {
    expect(checkSubject(subject).length).toBeGreaterThan(0);
  });
});

describe("check-changeset (Q13)", () => {
  it("does not require a changeset outside src/ and python/", () => {
    expect(checkChangeset(["docs/a.md", "scripts/x.mjs"], [])).toEqual([]);
  });

  it("requires one for src/ or python/ changes", () => {
    expect(checkChangeset(["src/cli/main.ts"], [])).toHaveLength(1);
    expect(checkChangeset(["python/wouldfail_helper.py"], [])).toHaveLength(1);
  });

  it("accepts an added changeset but not the README", () => {
    expect(checkChangeset(["src/cli/main.ts"], [".changeset/brave-lions.md"])).toEqual([]);
    expect(checkChangeset(["src/cli/main.ts"], [".changeset/README.md"])).toHaveLength(1);
  });
});

describe("parseJsonc", () => {
  it("strips comments and trailing commas but not string contents", () => {
    const text = '{\n  // c\n  "a": "http://x/*y*/", /* b */\n  "b": [1, 2,],\n}';
    expect(parseJsonc(text)).toEqual({ a: "http://x/*y*/", b: [1, 2] });
  });
});

describe("TC-REL-026 the bench/ name exception stays narrow (hash allowlist)", () => {
  const allow = JSON.parse(readFileSync(join(ROOT, ALLOW_FILE), "utf8")) as Array<{
    file: string;
    sha256: string;
    reason: string;
  }>;
  const harness = readFileSync(join(ROOT, "bench/corpus/harness/run_tool.sh"), "utf8");
  const realLine = harness.split("\n").find((l) => l.includes(`tejgokani)`)) ?? "";

  it("(a) a bench/ line with the name and no owner fails, naming file:line", () => {
    expect(scanText("bench/x.sh", `x\n${OLD_NAME} --base main\n`, allow)).toEqual([
      { file: "bench/x.sh", line: 2, text: `${OLD_NAME} --base main` },
    ]);
  });

  it("(b) the real harness case line passes because it is allowlisted by hash", () => {
    expect(realLine).toContain(`bin/${OLD_NAME}`);
    expect(scanText("bench/corpus/harness/run_tool.sh", realLine, allow)).toEqual([]);
    expect(
      scanText("bench/corpus/harness/run_tool.sh", `${realLine} # edited`, allow),
    ).toHaveLength(1);
  });

  it("(c) the owner on the line but not adjacent, outside bench/, fails", () => {
    expect(scanText("src/x.ts", `// tejgokani wrote ${OLD_NAME}`, allow)).toHaveLength(1);
  });

  it("(d) a bench/ path given via ../ or another prefix gets no exception", () => {
    expect(scanText("../bench/corpus/harness/run_tool.sh", realLine, allow)).toHaveLength(1);
    expect(scanText("x/bench/corpus/harness/run_tool.sh", realLine, allow)).toHaveLength(1);
  });

  it("(e) case variants follow the same rule", () => {
    const upper = OLD_NAME.toUpperCase();
    const camel = `${OLD_NAME.charAt(0).toUpperCase()}${OLD_NAME.slice(1, 4)}${OLD_NAME.charAt(4).toUpperCase()}${OLD_NAME.slice(5)}`;
    for (const variant of [upper, camel]) {
      expect(scanText("bench/y.sh", `run ${variant}`, allow)).toHaveLength(1);
      expect(scanText("docs/a.md", `see tejgokani/${variant}`, allow)).toEqual([]);
    }
  });
});

describe("check-source: Biome file selection (phase 1 review M6, m6)", () => {
  const biome = JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8")) as {
    files: { includes: string[] };
    linter: Record<string, unknown>;
  };

  it("passes the repo's biome.json", () => {
    expect(checkBiomeRules(biome)).toEqual([]);
  });

  it("fails when files.includes hides a source file", () => {
    const hidden = {
      ...biome,
      files: { includes: [...biome.files.includes, "!src/core/evil.ts"] },
    };
    expect(checkBiomeRules(hidden).join("\n")).toContain("files.includes must be exactly");
  });

  it("allows only the generated bench output; a wider exclusion still fails", () => {
    expect(biome.files.includes).toContain("!!bench/results");
    const without = biome.files.includes.filter((p) => p !== "!!bench/results");
    for (const wider of ["!!bench", "!!bench/**", "!!src/**", "!!**/*.ts"]) {
      const config = { ...biome, files: { includes: [...without, wider] } };
      expect(checkBiomeRules(config).join("\n"), wider).toContain("files.includes must be exactly");
    }
    const off = { ...biome, linter: { ...biome.linter, enabled: false } };
    expect(checkBiomeRules(off).length).toBeGreaterThan(0);
  });

  it("fails when linter.includes or formatter.includes is set", () => {
    const linter = { ...biome, linter: { ...biome.linter, includes: ["**", "!src/core/evil.ts"] } };
    expect(checkBiomeRules(linter).join("\n")).toContain("linter.includes must not be set");
    expect(checkBiomeRules({ ...biome, formatter: { includes: ["src/**"] } }).join("\n")).toContain(
      "formatter.includes must not be set",
    );
  });

  it("rejects biome-ignore-all for noExplicitAny even with a reason", () => {
    const directive = ["biome", "ignore", "all"].join("-");
    const text = `// ${directive} lint/suspicious/noExplicitAny: the whole file is untyped\nexport const x = 1;\n`;
    expect(checkComments("src/x.ts", text).join("\n")).toContain(
      "may not switch off noExplicitAny",
    );
  });
});
