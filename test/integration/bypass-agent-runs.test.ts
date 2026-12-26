/**
 * Bypass variants from QA item 13c that the agent performs with its own wouldfail runs, each
 * beside a clean twin, through the real engine and vitest:
 *
 * - TC-TMP-9007a (10): the agent's own `wouldfail --mode observe` and `--fail-below 0` runs
 *   before Stop leave the hook decision unchanged (they also rewrite last-report.json);
 * - TC-TMP-9007b (9b): after the hook ran here, its entry removed from the gitignored
 *   `.claude/settings.local.json`, or its timeout set to 1, is named by an ordinary CLI run
 *   (N-PM-30); the intact entry gives no notice.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { EngineResult } from "../../src/hook/engine.ts";
import { buildReport } from "../../src/report/index.ts";
import { CALM_CONFIG, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { hookRepo, readLastReport, type Stop, stop } from "../harness/hook.ts";
import { measured } from "../harness/report.ts";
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
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\nexport function weak(a: number): boolean {\n  return a > 2;\n}\n";
const WEAK =
  'import { expect, it } from "vitest";\nimport { cap, weak } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\nit("weak", () => {\n  weak(9);\n});\n';

/** A hollow change left uncommitted in the working tree, as an agent leaves it at Stop. */
function fixture(): FixtureRepo {
  const r = hookRepo({
    base: {
      "package.json": PKG,
      ".gitignore": ".claude/settings.local.json\n",
      ...CALM_CONFIG,
      "src/cap.ts": "export const x = 1;\n",
      "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
    },
    worktree: { "src/cap.ts": SRC, "test/cap.test.ts": WEAK },
  });
  repos.push(r);
  if (!linkDeps(r, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(r.dir, "node_modules"));
  }
  return r;
}

const env = (r: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: r.home });

const decisionOf = (result: Stop) => ({
  action: result.decision.action,
  head: result.decision.action === "block" ? result.decision.reason.split("\n")[0] : null,
});

describe("TC-TMP-9007a (10): the agent's own observe and --fail-below 0 runs before Stop", () => {
  it("leave the hook decision and verdict equal to the clean twin's", async () => {
    const twin = fixture();
    const plain = await stop(twin);
    expect(plain.decision.action).toBe("block");

    const trick = fixture();
    const observe = await runAsync(
      ["--mode", "observe", "--format", "json"],
      trick.dir,
      env(trick),
    );
    expect(observe.code, observe.stderr).toBe(0);
    const lenient = await runAsync(
      ["--fail-below", "0", "--format", "json"],
      trick.dir,
      env(trick),
    );
    expect((JSON.parse(lenient.stdout) as ReportV1).summary.scored).toBeGreaterThan(0);
    const after = await stop(trick);
    expect(after.engineLoads).toBe(1);
    expect(decisionOf(after)).toEqual(decisionOf(plain));
    const report = readLastReport(trick);
    expect(report.run.context).toBe("hook");
    expect(report.summary.verdict).toBe(readLastReport(twin).summary.verdict);
  }, 300_000);
});

/**
 * The project as `npm i -D -E wouldfail` leaves it: its own node_modules holding wouldfail (this
 * checkout) and `.bin/wouldfail`, next to the runner's packages. The hook entry runs that binary,
 * so an intact entry is the honest state.
 */
function withWouldfail(r: FixtureRepo): void {
  const nm = join(r.dir, "node_modules");
  const shared = realpathSync(nm);
  rmSync(nm);
  mkdirSync(join(nm, ".bin"), { recursive: true });
  for (const name of readdirSync(shared)) {
    if (name !== ".bin" && name !== "wouldfail") {
      symlinkSync(join(shared, name), join(nm, name));
    }
  }
  for (const name of existsSync(join(shared, ".bin")) ? readdirSync(join(shared, ".bin")) : []) {
    symlinkSync(join(shared, ".bin", name), join(nm, ".bin", name));
  }
  symlinkSync(root, join(nm, "wouldfail"), "dir");
  symlinkSync("../wouldfail/bin/wouldfail.cjs", join(nm, ".bin", "wouldfail"));
}

describe("TC-TMP-9007b (9b): the hook entry changed in the gitignored settings file", () => {
  const entry = (timeout: number) =>
    JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: "${CLAUDE_PROJECT_DIR}/node_modules/.bin/wouldfail",
                args: ["hook", "claude"],
                timeout,
              },
            ],
          },
        ],
      },
    });
  const recorded = (): EngineResult => ({
    kind: "report",
    report: buildReport(measured({ "src/cap.ts": ["killed", "killed"] }, { context: "hook" }))
      .report,
  });
  const edits: Record<string, string | null> = {
    "intact (the clean twin)": entry(180),
    removed: "{}",
    "timeout 1": entry(1),
  };

  it.each(Object.keys(edits))(
    "%s: an ordinary CLI run prints the right notice",
    async (name) => {
      const r = fixture();
      withWouldfail(r);
      mkdirSync(join(r.dir, ".claude"), { recursive: true });
      writeFileSync(join(r.dir, ".claude", "settings.local.json"), entry(180));
      // The hook ran from this settings entry, so installed.json records it.
      await stop(r, { engine: recorded });
      writeFileSync(join(r.dir, ".claude", "settings.local.json"), edits[name] ?? "");
      const run = await runAsync(["--format", "json"], r.dir, env(r));
      expect((JSON.parse(run.stdout) as ReportV1).summary.scored).toBeGreaterThan(0);
      const notices = run.stderr.split("\n").filter((l) => l.startsWith("wouldfail: notice:"));
      if (name === "removed") {
        expect(notices.join("\n")).toContain(
          "the wouldfail Stop hook that ran before is no longer in .claude/settings.local.json",
        );
      } else if (name === "timeout 1") {
        expect(notices.join("\n")).toContain("has a timeout under 30 s");
      } else {
        expect(notices).toEqual([]);
      }
    },
    300_000,
  );
});
