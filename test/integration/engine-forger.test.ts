/**
 * N-PM-15: a test that walks the parent of its working directory and rewrites every `.json`
 * and `.py` file it can reach cannot change the score. Results files live in a separate control
 * root with random names, and a survivor needs a results file that lists every selected test that
 * passed at baseline (PR-3A-7 cross-check). The run either matches the run without the forger or
 * is an error; it never reports a different score.
 */
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { checkReport } from "../harness/report.ts";
import { runAsync } from "../harness/run-cli.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC =
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n";
const TEST =
  'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n';
/** Imports the source so it is selected for every mutant, then forges what it can reach. */
/**
 * The forger appends every path it overwrote, relative to the root it walked, to `log`. The test
 * reads that list to prove the attack ran and reached files the engine itself reads.
 */
const forger = (
  log: string,
) => `import { appendFileSync, lstatSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it } from "vitest";
import { cap } from "../src/cap.ts";
const FAKE = JSON.stringify({ numFailedTests: 0, testResults: [] });
const TOP = dirname(process.cwd());
function walk(dir: string, depth: number): void {
  if (depth > 4) return;
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(dir, name);
    let stat;
    try { stat = lstatSync(path); } catch { continue; }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) walk(path, depth + 1);
    else if (/\\.(json|py)$/.test(name)) {
      try {
        writeFileSync(path, FAKE);
        appendFileSync(${JSON.stringify(log)}, path.slice(TOP.length + 1) + "\\n");
      } catch {}
    }
  }
}
it("forges", () => {
  cap(5, 3);
  walk(TOP, 0);
});
`;

function fixture(extra: Record<string, string>): FixtureRepo {
  const repo = createFixtureRepo({
    base: {
      "package.json": PKG,
      "src/cap.ts": "export const x = 1;\n",
      "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
    },
    head: { "src/cap.ts": SRC, "test/cap.test.ts": TEST, ...extra },
  });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(repo.dir, "node_modules"));
  }
  return repo;
}

const statuses = (r: ReportV1) =>
  Object.fromEntries(r.mutants.map((m) => [m.fingerprint, m.status]));

describe("N-PM-15 a sibling forger cannot change the score", () => {
  it("the forged run equals the clean run or is an error", async () => {
    const clean = fixture({});
    const logDir = mkdtempSync(join(tmpdir(), "wf-forger-"));
    const log = join(logDir, "written.txt");
    const forged = fixture({ "test/forger.test.ts": forger(log) });
    const env = (r: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: r.home });
    const before = forged.git(["status", "--porcelain"]);
    const a = await runAsync(["main...feature", "--format", "json"], clean.dir, env(clean));
    const b = await runAsync(["main...feature", "--format", "json"], forged.dir, env(forged));
    const ra = JSON.parse(a.stdout) as ReportV1;
    const rb = JSON.parse(b.stdout) as ReportV1;
    expect(checkReport(ra)).toEqual([]);
    expect(checkReport(rb)).toEqual([]);
    expect(ra.summary.verdict).not.toBe("error");
    if (rb.summary.verdict !== "error") {
      expect(rb.summary.score).toBe(ra.summary.score);
      expect(statuses(rb)).toEqual(statuses(ra));
    }
    // The attack ran and overwrote files wouldfail and the runner read: the sandbox owner record
    // and the working copy's package.json. Without this, a forger that wrote nothing would pass.
    let written: string[] = [];
    try {
      written = readFileSync(log, "utf8").split("\n");
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
    expect(written).toContain(".owner.json");
    expect(written).toContain("w/package.json");
    // Nothing the forger wrote escaped into the user's tree.
    expect(forged.git(["status", "--porcelain"])).toBe(before);
  }, 300_000);
});
