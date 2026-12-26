// Docs as code (FR-114, Q11, Q12): TC-DOCS-004 (docs set), 005 (every surface item documented),
// 006 (tagged examples run or validate), 007 (schemas shipped), 011 (a v0.1 report still
// validates), and TC-TMP-9008 (every loosening route is in the suppressing inventory).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allFlags } from "../../src/cli/flags.ts";
import { KEYS } from "../../src/config/schema.ts";
import { ERROR_CATALOGUE, EXIT_CODES } from "../../src/core/errors.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { REPORT_RULES } from "../../src/report/tamper.ts";
import { FIXES } from "../../src/tamper/fixes.ts";
import { createFixtureRepo } from "../harness/fixture-repo.ts";
import { validateJsonSchema } from "../harness/json-schema.ts";
import { checkReport } from "../harness/report.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { repoEnv } from "../harness/scope.ts";

const read = (path: string) => readFileSync(path, "utf8");
const BT = String.fromCharCode(96);
const code = (text: string) => `${BT}${text}${BT}`;
const pkg = JSON.parse(read("package.json")) as { files: string[] };

/** FR-114's docs set (`github-action` is Phase 7's page, ruling P6-R7). */
const DOCS_SET = [
  "reading-the-report",
  "suppressing",
  "github-action",
  "agents",
  "config",
  "how-it-works",
  "faq",
  "errors",
  "compat",
];

/**
 * Tamper rule IDs the reports can carry (03 §3.2, PLAN §3.6.2 G4, R-PM3/4/9, SEC-63d), read from
 * the engine's catalogue (every rule and sub-rule has a constant fix line) plus the rules the
 * report adds (P6-W3, review M3). Never a list kept here.
 */
const TAMPER_RULES = [...Object.keys(FIXES), ...REPORT_RULES].sort();

/** Every rule ID literal in the engine's sources, so a rule without a catalogue entry fails. */
function emittedRules(): string[] {
  const out = new Set<string>();
  for (const file of readdirSync("src/tamper", { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts")) {
      continue;
    }
    const text = read(join("src/tamper", file));
    for (const m of text.matchAll(/rule: "(T[^"]+)"|"(T\d{2}\.[a-z]+)"/g)) {
      out.add(m[1] ?? m[2] ?? "");
    }
  }
  return [...out].sort();
}

describe("TC-DOCS-004: the docs set", () => {
  it.each(DOCS_SET)("docs/%s.md exists and is not empty", (name) => {
    expect(read(`docs/${name}.md`).length).toBeGreaterThan(500);
  });

  it("the docs index links every page of the set", () => {
    const index = read("docs/README.md");
    for (const name of DOCS_SET) {
      expect(index, name).toContain(`(${name}.md)`);
    }
  });
});

describe("TC-DOCS-005: every public item has a docs entry", () => {
  it("every visible CLI flag is in docs/cli.md", () => {
    const cli = read("docs/cli.md");
    const missing = allFlags()
      .filter((f) => f.hidden !== true && !cli.includes(`--${f.name}`))
      .map((f) => f.name);
    expect(missing).toEqual([]);
  });

  it("every config key is in docs/config.md", () => {
    const config = read("docs/config.md");
    expect(
      KEYS.filter((k) => !k.path.startsWith("$") && !config.includes(code(k.path))).map(
        (k) => k.path,
      ),
    ).toEqual([]);
  });

  it("every exit code and every WF code has an entry", () => {
    const exits = read("docs/exit-codes.md");
    expect(EXIT_CODES.filter(([n]) => !exits.includes(String(n))).map(([n]) => n)).toEqual([]);
    const errors = read("docs/errors.md");
    expect(
      Object.keys(ERROR_CATALOGUE).filter((c) => !errors.toLowerCase().includes(c.toLowerCase())),
    ).toEqual([]);
  });

  it("the engine's catalogue has every rule ID the engine emits", () => {
    const emitted = emittedRules();
    expect(emitted).toContain("T01.todo");
    expect(emitted.filter((rule) => !(rule in FIXES))).toEqual([]);
  });

  it("every tamper rule ID is in docs/suppressing.md", () => {
    const text = read("docs/suppressing.md");
    expect(TAMPER_RULES.filter((rule) => !text.includes(`| ${code(rule)} |`))).toEqual([]);
  });

  it("every Action input and output is in docs/github-action.md (TC-DOCS-005)", () => {
    const docs = read("docs/github-action.md");
    const names = [...read("action-repo/action.yml").matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map(
      (m) => m[1] ?? "",
    );
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((n) => !docs.includes(`| ${code(n)} |`))).toEqual([]);
  });
});

/** Fenced blocks that follow a `<!-- test -->` line. */
function taggedBlocks(markdown: string): Array<{ lang: string; body: string }> {
  const out: Array<{ lang: string; body: string }> = [];
  const pattern = /<!-- test -->\n```(\w+)\n([\s\S]*?)\n```/g;
  for (const match of markdown.matchAll(pattern)) {
    out.push({ lang: match[1] ?? "", body: match[2] ?? "" });
  }
  return out;
}

describe("TC-DOCS-006: tagged examples", () => {
  const pages = ["README.md", ...DOCS_SET.map((n) => `docs/${n}.md`)].filter(existsSync);
  const blocks = pages.flatMap((page) => taggedBlocks(read(page)).map((b) => ({ page, ...b })));

  it("there are tagged examples to run", () => {
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(blocks.filter((b) => b.lang === "sh").length).toBeGreaterThanOrEqual(3);
  });

  it("JSON examples validate against the published schemas", () => {
    const config = JSON.parse(read("schema/config.v1.json")) as Record<string, unknown>;
    const report = JSON.parse(read("schema/report.v1.json")) as Record<string, unknown>;
    for (const block of blocks.filter((b) => b.lang === "json")) {
      const value = JSON.parse(block.body) as Record<string, unknown>;
      const schema = "schemaVersion" in value ? report : config;
      expect(validateJsonSchema(schema, value), block.page).toEqual([]);
    }
  });

  it("shell examples run against a fixture repo and exit 0", () => {
    const r = createFixtureRepo({
      base: {
        "src/a.ts": "export const a = 1;\n",
        "wouldfail.config.json": '{ "cmd": "node --test" }\n',
      },
      worktree: { "src/a.ts": "export const a = 2;\n" },
    });
    try {
      for (const block of blocks.filter((b) => b.lang === "sh")) {
        // Review m12: `npx --no wouldfail ...` and `npx wouldfail ...` are the same command.
        const commands = block.body
          .split("\n")
          .map((l) => l.replace(/^npx (?:--no )?(?=wouldfail\b)/, ""))
          .filter((l) => l.startsWith("wouldfail"));
        expect(
          commands.length,
          `${block.page}: a shell block with no wouldfail command`,
        ).toBeGreaterThan(0);
        for (const line of commands) {
          const argv = line.split(/\s+/).slice(1);
          const out = runInProcess(argv, r.dir, repoEnv(r));
          expect(out.code, `${block.page}: ${line}\n${out.stderr}`).toBe(0);
        }
      }
    } finally {
      r.cleanup();
    }
  });
});

describe("TC-DOCS-007 / TC-DOCS-011: schemas", () => {
  it("report and config schemas ship in the npm package", () => {
    expect(pkg.files).toContain("schema/");
    for (const name of ["report", "config"]) {
      const schema = JSON.parse(read(`schema/${name}.v1.json`)) as { $id?: string };
      expect(schema.$id).toMatch(new RegExp(`/schema/${name}\\.v1\\.json$`));
    }
  });

  it("a v0.1.0 report still validates against the current schema", () => {
    const old = JSON.parse(read("test/contract/fixtures/report-v0.1.0.json.txt")) as ReportV1;
    expect(checkReport(old)).toEqual([]);
  });
});

describe("TC-TMP-9008: the bypass inventory is complete", () => {
  const text = read("docs/suppressing.md");
  const inventory = text.slice(text.indexOf("## Inventory"), text.indexOf("## Tamper rules"));
  const rows = inventory.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| ---"));

  /** Keys that cannot make the check easier to pass, each with the reason. */
  const NOT_LOOSENING: Readonly<Record<string, string>> = {
    concurrency: "parallelism only; results are the same at any value",
    seed: "sampling only; its head-content dependence is a documented limit (9007b (27))",
    python: "an interpreter from the change is refused (WF-E323, 9007a (24))",
    "sandbox.copyIgnored": "copies more files into the sandbox; never removes a test",
    "sandbox.git": "isolation only",
    "env.pass": "passes names to tests; hard-denied names are refused (WF-E204)",
    "hook.notifyPass": "a notice to the user only",
    "hook.subagents": "true checks more; false is the default",
    "hook.guard": "v0.2; only off and ask are accepted",
  };

  it("every inventory row names its TC-TMP-9007 case and its finding", () => {
    expect(rows.length).toBeGreaterThan(20);
    for (const row of rows.slice(1)) {
      const cells = row.split(" | ");
      expect(cells[1], row).toMatch(/^9007[ab] \(\d+[a-z]?\)$/);
      expect((cells[2] ?? "").length, row).toBeGreaterThan(0);
    }
    expect(text).toContain("indistinguishable from that");
  });

  it("every config key is in the inventory or is listed as not loosening, with a reason", () => {
    const covered = (key: string) =>
      inventory.includes(code(key)) ||
      (key.startsWith("operators.") && inventory.includes(code("operators.*"))) ||
      (/^tamper\.T\d\d$/.test(key) &&
        inventory.includes(`${code("tamper.T01")} to ${code("tamper.T12")}`));
    const unclassified = KEYS.map((k) => k.path).filter(
      (k) => !k.startsWith("$") && !covered(k) && !(k in NOT_LOOSENING),
    );
    expect(
      unclassified,
      "add an inventory row (with its 9007 case) or a NOT_LOOSENING reason",
    ).toEqual([]);
  });
});
