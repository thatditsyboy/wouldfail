/**
 * QA grid group 6, as narrowed by the coordinator's ruling of 2026-12-23 (option iii): every run
 * in the queue looks the same to a test. That covers the startup run, the mutant runs, the canaries
 * (pool, serial and end canaries) and the serial confirmations. "Looks the same" means the same
 * environment (names, random names normalised, value shapes), the same argv shape (test file
 * paths replaced by a placeholder), the same cwd, and none of the Action's GITHUB_*, RUNNER_* or
 * INPUT_* variables. Canaries run the test files of a mutant's selection (P4-D14), never a list
 * no mutant had: checked on jest, whose in-band tests see the CLI argv.
 *
 * The baselines are not held to this. A jest test can tell the pristine baseline from a queue run
 * by its command line (`--findRelatedTests`, parallel, no bail), an accepted limit in PLAN and
 * SECURITY.md. Only its environment and cwd are held to the queue's (the decoy load variable).
 *
 * Two test files reach different lines, so selections differ between mutants. The second test
 * reports a failure as EADDRINUSE, which makes its kills suspicious, so the serial phase (its
 * confirmations, fresh canaries and end canary) runs too. vitest and jest, CLI, hook and Action.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { runEngine } from "../harness/execute.ts";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { queueShape } from "../harness/run-shape.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HAS_JEST = existsSync(join(ROOT, "test", ".deps", "jest@29.7.0"));
const scratch = mkdtempSync(join(tmpdir(), "wf-shape-"));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * The test file `name`: it logs what it was given, one JSON line per file per run, then asserts.
 * `run` (the random variables' raw values) is unique per spawn, so lines group into runs.
 */
function testFile(log: string, esm: boolean, name: string, body: string): string {
  const logBody = `const shape = (v) => String(v).replace(/[0-9a-f]{6,}/g, "h").replace(/\\d+/g, "n");
const keys = Object.keys(process.env).sort();
const random = keys.filter((k) => /^_[A-Z0-9]{9}$/.test(k));
const isTest = (a) => /\\.test\\.[jt]s$/.test(a);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  file: ${JSON.stringify(name)},
  run: random.map((k) => process.env[k]).sort().join(" "),
  names: keys.map((k) => (/^_[A-Z0-9]{9}$/.test(k) ? "_R" : k)).sort(),
  values: random.map((k) => shape(process.env[k])).sort(),
  ci: keys.filter((k) => /^(GITHUB|RUNNER|INPUT)_/.test(k)),
  argv: process.argv.slice(2).map((a) => (isTest(a) ? "<test>" : shape(a))),
  tests: process.argv.slice(2).filter(isTest).sort(),
  cwd: shape(process.cwd()),
}) + "\\n");
`;
  return esm
    ? `import { appendFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { fee } from "../src/fee.ts";\n${logBody}${body}`
    : `const { appendFileSync } = require("node:fs");\nconst { fee } = require("../src/fee.js");\n${logBody}${body}`;
}

const SRC_TS = [
  "export function fee(qty: number, max: number): number {",
  "  if (qty > max) {",
  "    return max * 2;",
  "  }",
  "  return qty + 1;",
  "}",
  "",
].join("\n");
const SRC_JS = `${SRC_TS.replace("export function fee(qty: number, max: number): number {", "function fee(qty, max) {")}module.exports = { fee };\n`;

/** What an Action job's environment holds that a test must never see. */
const ACTION_ENV = {
  GITHUB_ACTIONS: "true",
  GITHUB_TOKEN: "ghs_secret",
  GITHUB_WORKSPACE: "/home/runner/work/r/r",
  GITHUB_EVENT_PATH: "/home/runner/work/_temp/event.json",
  GITHUB_RUN_ID: "123",
  RUNNER_TEMP: "/home/runner/work/_temp",
  RUNNER_OS: "Linux",
  INPUT_MODE: "analyze",
  "INPUT_GITHUB-TOKEN": "ghs_secret",
};

interface Line {
  readonly file: string;
  readonly run: string;
  readonly names: readonly string[];
  readonly values: readonly string[];
  readonly ci: readonly string[];
  readonly argv: readonly string[];
  readonly tests: readonly string[];
  readonly cwd: string;
}

const cases: Array<["jest" | "vitest", "cli" | "hook" | "action"]> = [
  ["jest", "cli"],
  ["jest", "hook"],
  ["jest", "action"],
  ["vitest", "cli"],
  ["vitest", "hook"],
  ["vitest", "action"],
];

describe("every queue run looks the same to a test (QA grid group 6, ruling 2026-12-23)", () => {
  for (const [runner, context] of cases) {
    it.skipIf(runner === "jest" && !HAS_JEST)(
      `${runner}, ${context}`,
      async () => {
        const esm = runner === "vitest";
        const ext = esm ? "ts" : "js";
        const log = join(scratch, `${runner}-${context}.ndjson`);
        const repo = createFixtureRepo({
          base: {
            "package.json": esm
              ? JSON.stringify({ type: "module", devDependencies: { vitest: "*" } })
              : JSON.stringify({ devDependencies: { jest: "*" } }),
            [`src/fee.${ext}`]: esm ? "export const one = 1;\n" : "module.exports = { one: 1 };\n",
            [`test/a.test.${ext}`]: esm
              ? 'import { it } from "vitest";\nit("x", () => {});\n'
              : 'it("x", () => {});\n',
            "wouldfail.config.json": '{ "concurrency": 1, "maxMutants": 6, "minTimeout": 30 }\n',
          },
          head: {
            [`src/fee.${ext}`]: esm ? SRC_TS : SRC_JS,
            // Reaches the `qty + 1` branch only.
            [`test/a.test.${ext}`]: testFile(
              log,
              esm,
              "a",
              'it("small", () => { expect(fee(1, 5)).toBe(2); });\n',
            ),
            // Reaches the `max * 2` branch only; its failures read as port contention.
            [`test/b.test.${ext}`]: testFile(
              log,
              esm,
              "b",
              'it("large", () => { if (fee(9, 5) !== 10) { throw new Error("listen EADDRINUSE: address already in use :::4123"); } });\n',
            ),
          },
        });
        repos.push(repo);
        if (!linkDeps(repo, esm ? "vitest@4.1.12" : "jest@29.7.0")) {
          symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
        }
        const env = {
          PATH: process.env["PATH"],
          HOME: repo.home,
          ...(context === "action" ? ACTION_ENV : {}),
        };
        const run = await runEngine(repo.dir, {
          range: "main...feature",
          context,
          env,
          budgetMs: 240_000,
        });
        expect(run.summary.error, run.table.join("\n")).toBeNull();
        const lines = readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Line);
        // Group the lines into runs, in the order the runs started.
        const byRun = new Map<string, Line[]>();
        for (const line of lines) {
          byRun.set(line.run, [...(byRun.get(line.run) ?? []), line]);
        }
        const runs = [...byRun.values()];
        const [, pristine, ...queue] = runs;
        // The file list is one placeholder in the shape (test/harness/run-shape.ts); it is checked
        // against the mutant selections below.
        const shape = (l: Line) => queueShape(l);
        const envOf = (l: Line) =>
          JSON.stringify({ names: l.names, values: l.values, ci: l.ci, cwd: l.cwd });
        // The serial phase ran: suspicious kills were confirmed, so there are more queue runs
        // than the startup run, the mutants and the counted canaries alone could make.
        const executed = [...run.summary.mutants.values()].filter((m) => m.status !== "not-run");
        const confirmed = executed.filter(
          (m) => m.status === "killed" && m.tests.includes(`test/b.test.${ext}`),
        );
        expect(confirmed.length, run.table.join("\n")).toBeGreaterThan(0);
        expect(queue.length).toBeGreaterThanOrEqual(
          1 + executed.length + run.summary.canaries.count,
        );
        // One shape for every queue run.
        const shapes = new Set(queue.map((r) => shape(r[0] as Line)));
        expect([...shapes], `${runner} ${context}:\n${[...shapes].join("\n")}`).toHaveLength(1);
        // Canaries run a mutant's selection: on jest every queue run's argv lists exactly the
        // test files of some mutant run (or the startup run's, the first selection).
        // PE-43: a canary's partner is owed and always runs, so this holds under reserve pressure.
        const selections = new Set(executed.map((m) => [...m.tests].sort().join(" ")));
        if (!esm) {
          const startup = ((queue[0] ?? [])[0] as Line).tests.join(" ");
          for (const r of queue.slice(1)) {
            const tests = (r[0] as Line).tests.join(" ");
            const all = [...run.summary.mutants.entries()].map(
              ([id, m]) =>
                `${id} ${m.status}/${m.statusReason ?? "-"}${m.escalated === true ? " escalated" : ""} [${m.tests.join(" ")}]`,
            );
            expect(
              [...selections, startup],
              `${runner} ${context}: ${tests}\nmutants:\n${all.join("\n")}\nruns:\n${queue.map((q) => (q[0] as Line).tests.join(" ")).join("\n")}`,
            ).toContain(tests);
          }
        }
        // The pristine baseline: same environment and cwd as the queue (the decoy); its argv may
        // differ (the accepted limit above).
        expect(envOf((pristine ?? [])[0] as Line), `${runner} ${context}: pristine`).toBe(
          envOf((queue[0] ?? [])[0] as Line),
        );
        // Nothing from the Action's job environment reaches a test.
        for (const line of lines) {
          expect(line.ci).toEqual([]);
        }
      },
      600_000,
    );
  }
});
