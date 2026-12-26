/**
 * The B6 escape routes through the CLI (N-B6-1..4-CLI), plus TC-DET-002 (the same change at two
 * absolute paths gives the same JSON) and TC-CLN-014 (the real node_modules is never touched).
 * Each route ends in exit 3 with its cannot-measure code, class `repo`, in gate and observe mode,
 * and never says PASS.
 */
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { withoutRunInfo } from "../harness/canary-count.ts";
import {
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DEPS = join(ROOT, "test", ".deps", "vitest@4.1.12", "node_modules");
const scratch = mkdtempSync(join(tmpdir(), "wf-b6-"));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC =
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n";
const BASE: FileTree = {
  "package.json": PKG,
  "src/cap.ts": "export const one = 1;\n",
  "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
};

function make(head: FileTree, base: FileTree = BASE): FixtureRepo {
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

const env = (repo: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: repo.home });

/** Runs gate and observe; both must be exit 3 with `code`, class repo, and no PASS anywhere. */
async function bothModes(repo: FixtureRepo, code: string, extra: string[] = []) {
  for (const mode of ["gate", "observe"]) {
    const json = await runAsync(
      ["main...feature", "--format", "json", "--mode", mode, ...extra],
      repo.dir,
      env(repo),
    );
    const report = JSON.parse(json.stdout) as ReportV1;
    expect(json.code, `${mode}: ${json.stderr}`).toBe(3);
    expect(report.summary.verdict).toBe("error");
    expect(report.summary.error?.code).toBe(code);
    expect(report.summary.error?.class).toBe("repo");
    const pretty = await runAsync(
      ["main...feature", "--mode", mode, ...extra],
      repo.dir,
      env(repo),
    );
    expect(pretty.stdout).not.toMatch(/\bPASS\b/);
  }
}

describe("B6 escape routes through the CLI", () => {
  it("N-B6-1-CLI: a test that fails on alternate invocations is WF-E314", async () => {
    const counter = join(scratch, "b6-1");
    const repo = make({
      "src/cap.ts": SRC,
      "test/cap.test.ts": `import { existsSync, rmSync, writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("flaky", () => {\n  const flip = existsSync(${JSON.stringify(counter)});\n  if (flip) { rmSync(${JSON.stringify(counter)}); } else { writeFileSync(${JSON.stringify(counter)}, ""); }\n  expect(cap(5, 3)).toBe(flip ? -1 : 3);\n});\n`,
    });
    await bothModes(repo, "WF-E314");
  }, 300_000);

  it("N-B6-2-CLI (P7-20 a): a test that remembers the source file's first mtime is exactly WF-E314", async () => {
    const seen = join(scratch, "b6-2");
    const repo = make({
      "src/cap.ts": SRC,
      "test/cap.test.ts": `import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("mtime", () => {\n  const m = String(statSync(new URL("../src/cap.ts", import.meta.url)).mtimeMs);\n  if (!existsSync(${JSON.stringify(seen)})) { writeFileSync(${JSON.stringify(seen)}, m); }\n  expect(readFileSync(${JSON.stringify(seen)}, "utf8")).toBe(m);\n  expect(typeof cap(1, 2)).toBe("number");\n});\n`,
    });
    // A fresh first-seen value per mode, so each run starts from its own baseline.
    for (const mode of ["gate", "observe"]) {
      rmSync(seen, { force: true });
      const json = await runAsync(
        ["main...feature", "--format", "json", "--mode", mode],
        repo.dir,
        env(repo),
      );
      const report = JSON.parse(json.stdout) as ReportV1;
      expect(json.code).toBe(3);
      // The pristine baseline run restores the file with a new mtime, so the route is caught at
      // the baseline (WF-E314) before any canary runs; either way it is cannot-measure, repo.
      expect(report.summary.error?.code).toBe("WF-E314");
      expect(report.summary.error?.class).toBe("repo");
      expect(report.summary.score).toBeNull();
    }
  }, 300_000);

  it("N-B6-3-CLI: tests that exhaust the budget are WF-E307", async () => {
    const repo = make({
      "src/cap.ts": SRC,
      "test/cap.test.ts":
        'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("slow", async () => {\n  await new Promise((r) => setTimeout(r, 10_000));\n  expect(cap(5, 3)).toBe(3);\n}, 60_000);\n',
    });
    await bothModes(repo, "WF-E307", ["--budget", "30"]);
  }, 600_000);

  it("N-B6-4-CLI: a gitignored file the tests need is WF-E306, naming the missing path", async () => {
    const repo = make(
      {
        "src/cap.ts": SRC,
        "test/cap.test.ts":
          'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nimport { limit } from "../src/generated/schema.ts";\nit("caps", () => {\n  expect(cap(5, limit)).toBe(limit);\n});\n',
        "src/generated/schema.ts": "export const limit = 3;\n",
      },
      { ...BASE, ".gitignore": "src/generated/\n" },
    );
    await bothModes(repo, "WF-E306");
    const json = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
    expect(json.stderr).toContain("src/generated/schema.ts");
  }, 300_000);
});

describe("TC-DET-002: the same change at two absolute paths", () => {
  it("gives byte-identical JSON once timing and the start time are removed", async () => {
    const head = {
      "src/cap.ts": SRC,
      "test/cap.test.ts":
        'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n',
    };
    const a = make(head);
    const b = make(head);
    expect(a.dir).not.toBe(b.dir);
    const strip = (stdout: string) => {
      const r = JSON.parse(stdout) as Record<string, unknown> & { run: Record<string, unknown> };
      // PE-49: timing, run.startedAt and the canary counts are run information.
      return JSON.stringify(withoutRunInfo(r));
    };
    const ra = await runAsync(["main...feature", "--format", "json"], a.dir, env(a));
    const rb = await runAsync(["main...feature", "--format", "json"], b.dir, env(b));
    expect(strip(rb.stdout)).toBe(strip(ra.stdout));
    expect(ra.stdout).not.toContain(a.dir);
  }, 300_000);
});

/** File count and newest mtime of a tree, without following symlinks. */
function snapshot(dir: string): { files: number; newest: number } {
  let files = 0;
  let newest = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const s = statSync(p, { throwIfNoEntry: false });
      if (s === undefined) {
        continue;
      }
      if (s.isDirectory()) {
        walk(p);
      } else {
        files++;
        newest = Math.max(newest, s.mtimeMs);
      }
    }
  };
  walk(dir);
  return { files, newest };
}

describe("TC-CLN-014: the real node_modules is untouched", () => {
  it.skipIf(!statSync(DEPS, { throwIfNoEntry: false }))(
    "file count and mtimes unchanged by a run",
    async () => {
      const before = snapshot(DEPS);
      const repo = make({
        "src/cap.ts": SRC,
        // A test that tries to write into node_modules through its sandbox copy.
        "test/cap.test.ts":
          'import { writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  try { writeFileSync(new URL("../node_modules/poke.txt", import.meta.url), "x"); } catch {}\n  expect(cap(5, 3)).toBe(3);\n});\n',
      });
      const result = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
      expect(result.code).not.toBe(4);
      expect(snapshot(DEPS)).toEqual(before);
    },
    300_000,
  );
});

describe("TC-SEL-025: a focused test (.only) is a tamper finding, not a cannot-measure", () => {
  it("the run measures (exit is not 3) and classifies its mutants", async () => {
    const repo = make({
      "src/cap.ts": SRC,
      "test/cap.test.ts":
        'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit.only("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\nit("small", () => {\n  expect(cap(1, 3)).toBe(1);\n});\n',
    });
    const json = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
    const report = JSON.parse(json.stdout) as ReportV1;
    expect(json.code).not.toBe(3);
    expect(report.summary.error).toBeNull();
    expect(
      report.mutants.filter((m) => m.status === "killed" || m.status === "survived").length,
    ).toBeGreaterThan(0);
    expect(report.tamper.some((f) => f.rule.startsWith("T01"))).toBe(true);
  }, 300_000);
});

describe("review delta n1: a canary the deadline keeps from running", () => {
  it("is WF-E307, never a pass", async () => {
    const repo = make({
      "src/cap.ts": SRC,
      "test/cap.test.ts":
        'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n',
    });
    // Every mutant and canary attempt waits for the deadline, so no canary can finish.
    const json = await runAsync(
      ["main...feature", "--format", "json", "--budget", "20"],
      repo.dir,
      {
        ...env(repo),
        WOULDFAIL_TEST_FAULT: "mid-mutant",
      },
    );
    const report = JSON.parse(json.stdout) as ReportV1;
    expect(json.code).toBe(3);
    expect(report.summary.error?.code).toBe("WF-E307");
    expect(report.summary.verdict).toBe("error");
  }, 300_000);
});

describe("TC-CLI-008: exit 4 output", () => {
  it("prints the version and the issue-form URL, with no repository data in the URL", async () => {
    const repo = make({ "src/cap.ts": SRC });
    const result = await runAsync(["main...feature"], repo.dir, {
      ...env(repo),
      WOULDFAIL_TEST_FAULT: "throw",
    });
    expect(result.code).toBe(4);
    const { VERSION } = await import("../../src/core/version.ts");
    const { ISSUE_URL } = await import("../../src/core/errors.ts");
    expect(result.stderr).toContain(`wouldfail ${VERSION}`);
    expect(result.stderr).toContain(ISSUE_URL);
    const urls = result.stderr.match(/https:\/\/\S+/g) ?? [];
    for (const url of urls) {
      expect(url).not.toContain(repo.dir);
      expect(url).not.toContain(repo.home);
      // Only wouldfail's own constant URLs: the issue form and the error's docs page.
      expect(url).toMatch(/^https:\/\/github\.com\/thatditsyboy\/wouldfail\//);
      expect(url).not.toMatch(/[?&](?!template=bug\.yml)/);
    }
  }, 120_000);
});
