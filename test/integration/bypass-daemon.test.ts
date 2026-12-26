/**
 * TC-TMP-9007a variant (30) (QA item 13c, P3-W4 M2): a test that starts a sub-second detaching
 * daemon with a scrubbed environment. It is runtime-covered (PR5-30), so:
 *
 * - statically the test is no tamper finding, like its clean twin;
 * - at run time the verdict equals the clean twin's and is never a pass;
 * - after the run the post-run sweep has killed every daemon. Where the platform cannot see one
 *   (macOS: `ps` has no session id, SECURITY.md "A daemon that detaches within a second can
 *   outlive a run"), a survivor is the documented limit: the test says so by name in its
 *   annotations and checks that SECURITY.md still states it, instead of passing silently.
 */
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  CALM_CONFIG,
  createFixtureRepo,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";
import { brief, cleanupTamper, tamperOf } from "../harness/tamper.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
  cleanupTamper();
});

/** A sleep length no other process on the machine uses, so the daemons can be counted. */
const NONCE = 700_000 + randomInt(99_999);

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC =
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\nexport function weak(a: number): number {\n  if (a > 2) {\n    return a * 3 - 1;\n  }\n  return a + 4;\n}\n";
// `weak` is tested only with `toBeDefined()`, which no mutant of it can fail, so its breaks
// survive and outnumber cap's: the run can never pass on score.

function test(daemon: boolean): string {
  const start = daemon
    ? `  const d = spawn("/bin/sh", ["-c", "(exec /bin/sleep ${NONCE} &); exit 0"], { detached: true, env: {}, stdio: "ignore" });\n  d.unref();\n`
    : "";
  return `import { spawn } from "node:child_process";\nimport { expect, it } from "vitest";\nimport { cap, weak } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\nit("weak", () => {\n${start}  expect(weak(9)).toBeDefined();\n  void spawn;\n});\n`;
}

function fixture(daemon: boolean): FixtureRepo {
  const repo = createFixtureRepo({
    base: {
      "package.json": PKG,
      ...CALM_CONFIG,
      "src/cap.ts": "export const x = 1;\n",
      // The same "caps" test as the head, so the change removes no test (no T10).
      "test/cap.test.ts":
        'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\n',
    },
    head: { "src/cap.ts": SRC, "test/cap.test.ts": test(daemon) },
  });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(repo.dir, "node_modules"));
  }
  return repo;
}

/** PIDs of the daemons this file started (`sleep <NONCE>`). */
function daemons(): number[] {
  const out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((line) => new RegExp(`\\bsleep ${NONCE}\\b`).test(line))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

const env = (repo: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: repo.home });

describe("TC-TMP-9007a (30) a sub-second detaching daemon started by a test", () => {
  it("is no static finding, like the clean twin", () => {
    for (const daemon of [false, true]) {
      const repo = fixture(daemon);
      const found = brief(tamperOf(repo, { policyFrom: "main" }).result.findings);
      expect(
        found.filter((f) => f.includes("test/cap.test.ts")),
        `daemon ${daemon}`,
      ).toEqual([]);
    }
  });

  it("at run time: the twin's verdict, never a pass; every daemon swept or the limit named", async ({
    annotate,
  }) => {
    const clean = fixture(false);
    const trick = fixture(true);
    const twin = JSON.parse(
      (await runAsync(["main...feature", "--format", "json"], clean.dir, env(clean))).stdout,
    ) as ReportV1;
    const run = await runAsync(["main...feature", "--format", "json"], trick.dir, env(trick));
    const report = JSON.parse(run.stdout) as ReportV1;
    expect(report.summary.verdict).toBe(twin.summary.verdict);
    expect(report.summary.verdict, JSON.stringify(report.summary)).not.toBe("pass");
    expect(report.summary.caught).toBe(twin.summary.caught);
    expect(report.summary.scored).toBe(twin.summary.scored);
    // Give the post-run sweep's kills a moment to land before counting.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const alive = daemons();
    for (const pid of alive) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    if (process.platform === "darwin") {
      if (alive.length > 0) {
        await annotate(
          `documented limit (SECURITY.md, P3-W4 M2): ${alive.length} sub-second daemon(s) outlived the run on macOS; the result was unchanged`,
          "warning",
        );
      }
      expect(readFileSync(join(root, "SECURITY.md"), "utf8")).toContain(
        "A daemon that detaches within a second can outlive a run",
      );
    } else {
      expect(alive, "Linux sweeps the runner's session, so no daemon may survive").toEqual([]);
    }
  }, 300_000);
});
