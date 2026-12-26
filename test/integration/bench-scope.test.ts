// BEN: BT-15 scope precision on the 05b corpus (06d TC-BEN-115 ph2 part; PLAN §3.6.1 BT-15,
// 05b B26). `--dry-run --format json` on every corpus branch: no mutant outside the changed lines
// and none in a config file. Changed lines are computed here from `git diff -U0`, independently
// of the product's own diff parser.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pytestPythons } from "../harness/python.ts";
import { runAsync } from "../harness/run-cli.ts";

const CORPUS = fileURLToPath(new URL("../../bench/corpus/", import.meta.url));
let out = "";
let home = "";

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "wf-corpus-"));
  home = mkdtempSync(join(tmpdir(), "wf-home-"));
  execFileSync("python3", ["-I", join(CORPUS, "build.py"), "--out", join(out, "build")], {
    stdio: "ignore",
  });
}, 60_000);
afterAll(() => {
  rmSync(out, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const env = () => ({ PATH: process.env["PATH"], HOME: home });

/** Changed lines per file on the head side, from `git diff --unified=0`. */
function changedLines(repo: string, range: string): Map<string, Set<number>> {
  const text = execFileSync(
    "git",
    ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--unified=0", range],
    { cwd: repo, encoding: "utf8", env: { ...env(), GIT_CONFIG_NOSYSTEM: "1" } },
  );
  const out = new Map<string, Set<number>>();
  let file = "";
  for (const line of text.split("\n")) {
    const header = /^\+\+\+ b\/(.*)$/.exec(line);
    if (header !== null) {
      file = header[1] ?? "";
      out.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk !== null) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let i = 0; i < count; i++) {
        out.get(file)?.add(start + i);
      }
    }
  }
  return out;
}

interface Dry {
  files: Array<{ path: string; role: string }>;
  mutants: Array<{ file: string; anchor: { line: number; endLine: number } }>;
}

const FIXTURES = ["fx-vitest-ts", "fx-jest-js", "fx-pytest-py"];
const CONFIGS = ["vitest.config.ts", "jest.config.js", "pyproject.toml"];

describe("BT-15 scope precision on bench/corpus", () => {
  it.each(FIXTURES)(
    "TC-BEN-115 (ph2) %s: 0 mutants outside changed lines, 0 in config files",
    async (fx) => {
      const repo = join(out, "build", fx);
      const truth = JSON.parse(readFileSync(join(CORPUS, "ground-truth.json"), "utf8")) as {
        fixtures: Record<string, { branches: Record<string, unknown> }>;
      };
      for (const branch of Object.keys(truth.fixtures[fx]?.branches ?? {})) {
        const range = `main...${branch}`;
        // Python needs an interpreter for its front end (Phase 4); skipped when none has pytest.
        const python = fx === "fx-pytest-py" ? pytestPythons()[0] : undefined;
        if (fx === "fx-pytest-py" && python === undefined) {
          return;
        }
        const pin = python === undefined ? [] : ["--python", python];
        const result = await runAsync(
          ["--dry-run", "--format", "json", range, ...pin],
          repo,
          env(),
        );
        expect(result.code, result.stderr).toBe(0);
        const dry = JSON.parse(result.stdout) as Dry;
        const changed = changedLines(repo, range);
        if (fx !== "fx-pytest-py" && branch === "agent-pr") {
          expect(dry.mutants.length).toBeGreaterThan(20);
        }
        for (const m of dry.mutants) {
          const lines = changed.get(m.file) ?? new Set<number>();
          const overlaps = [...lines].some((l) => l >= m.anchor.line && l <= m.anchor.endLine);
          expect(overlaps, `${fx} ${branch} ${JSON.stringify(m)}`).toBe(true);
          expect(CONFIGS.some((c) => m.file.endsWith(c)) || /\.config\./.test(m.file)).toBe(false);
        }
        for (const file of dry.files.filter((f) => CONFIGS.some((c) => f.path.endsWith(c)))) {
          expect(file.role).toBe("config");
        }
      }
    },
  );
});

describe("BT-1 reach on bench/corpus (P2-W5 M1, P2-W7)", () => {
  it("stats.ts:3 and :4 get candidates; mask.js:4 is a documented miss, listed as no mutable code", async () => {
    const run = async (fx: string) => {
      const result = await runAsync(
        ["--dry-run", "--format", "json", "--max-mutants", "1000", "main...agent-pr"],
        join(out, "build", fx),
        env(),
      );
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as Omit<Dry, "files"> & {
        files: Array<{ path: string; noMutableCodeLines?: number }>;
      };
    };
    const at = (dry: Pick<Dry, "mutants">, file: string, line: number) =>
      dry.mutants.filter(
        (m) => m.file === file && m.anchor.line <= line && line <= m.anchor.endLine,
      );
    const ts = await run("fx-vitest-ts");
    expect(at(ts, "src/stats.ts", 3).length).toBeGreaterThan(0);
    expect(at(ts, "src/stats.ts", 4).length).toBeGreaterThan(0);
    const js = await run("fx-jest-js");
    expect(at(js, "src/mask.js", 4)).toEqual([]);
    expect(js.files.find((f) => f.path === "src/mask.js")?.noMutableCodeLines).toBeGreaterThan(0);
  });
});
