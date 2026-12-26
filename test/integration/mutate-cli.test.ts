// MUT through the CLI on real repositories (06a TC-MUT-037, 038, 043, 076, 084, 087; TC-DIF-030;
// 02 §3.3 `--dry-run` and `doctor --mutants`). Phase 2 runs generation only: no sandbox, no test.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";
import { repoEnv, scopeOf } from "../harness/scope.ts";

const repos: FixtureRepo[] = [];
const dirs: string[] = [];
function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

interface DryMutant {
  id: string;
  fingerprint: string;
  file: string;
  line: number;
  anchor: { line: number; endLine: number };
  operator: string;
  status: string;
  statusReason: string | null;
}
interface DryRun {
  run: {
    seed: number;
    candidates: number;
    sampled: boolean;
    linesSampled: { mutated: number; total: number };
    filesSampled: { sampled: number; total: number };
    dispatch: string[];
  };
  notSampled: string[];
  files: Array<{ path: string; mutants: number }>;
  mutants: DryMutant[];
}

async function dry(r: FixtureRepo, args: string[], cwd = r.dir): Promise<DryRun> {
  const result = await runAsync(["--dry-run", "--format", "json", ...args], cwd, repoEnv(r));
  expect(
    result.stderr.replace(/wouldfail: notice WF-W207[^\n]*\n(\s+(fix|docs):[^\n]*\n)*/g, ""),
  ).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as DryRun;
}

const selected = (d: DryRun) => d.mutants.filter((m) => d.run.dispatch.includes(m.id));

/** `caps-sampling-lines`: 40 changed mutant lines in 4 files, 3 candidates per line. */
function linesFixture(): FixtureRepo {
  const file = (k: number) =>
    `export function f${k}(a, b, c, d, g) {\n${Array.from({ length: 10 }, (_, i) => `  g(a < b${i}, c === d${i});`).join("\n")}\n}\n`;
  return repo({
    base: { "README.md": "x\n" },
    head: Object.fromEntries([1, 2, 3, 4].map((k) => [`src/f${k}.js`, file(k)])),
  });
}

describe("caps and sampling through --dry-run", () => {
  it("TC-MUT-037 200 candidates, default caps: exactly 50 selected and run.sampled", async () => {
    const file = (k: number) =>
      `export function f${k}(a, b) {\n  let x;\n${Array.from({ length: 50 }, (_, i) => `  x = a${i} < b;`).join("\n")}\n  return;\n}\n`;
    const r = repo({
      base: { "README.md": "x\n" },
      head: Object.fromEntries([1, 2, 3, 4].map((k) => [`src/g${k}.js`, file(k)])),
    });
    const d = await dry(r, ["main...feature"]);
    expect(d.run.candidates).toBe(200);
    expect(d.run.dispatch).toHaveLength(50);
    expect(d.run.sampled).toBe(true);
    expect(selected(d).filter((m) => m.operator === "boundary")).toHaveLength(50);
  });

  it("TC-MUT-084 / TC-MUT-087 line-first: 40 lines then 10 seconds (CLI); 25 firsts (hook)", async () => {
    const r = linesFixture();
    const cli = await dry(r, ["main...feature"]);
    const picks = selected(cli);
    expect(picks).toHaveLength(50);
    const perLine = new Map<string, number>();
    for (const m of picks) {
      perLine.set(`${m.file}:${m.line}`, (perLine.get(`${m.file}:${m.line}`) ?? 0) + 1);
    }
    expect(perLine.size).toBe(40);
    expect([...perLine.values()].filter((n) => n === 2)).toHaveLength(10);
    // Each line's first pick is its highest-priority candidate (boundary).
    const order = cli.run.dispatch.map((id) => cli.mutants.find((m) => m.id === id) as DryMutant);
    expect(order.slice(0, 40).every((m) => m.operator === "boundary")).toBe(true);
    expect(cli.run.linesSampled).toEqual({ mutated: 40, total: 40 });
    expect(cli.run.filesSampled).toEqual({ sampled: 4, total: 4 });
    expect(cli.notSampled).toEqual([]);
    const tight = await dry(r, ["main...feature", "--max-mutants", "2"]);
    expect(tight.run.filesSampled).toEqual({ sampled: 2, total: 4 });
    expect(tight.notSampled).toHaveLength(2);

    const hook = await dry(r, ["--context", "hook"]);
    const hookPicks = selected(hook);
    expect(hookPicks).toHaveLength(25);
    expect(new Set(hookPicks.map((m) => `${m.file}:${m.line}`)).size).toBe(25);
    expect(hook.run.linesSampled).toEqual({ mutated: 25, total: 40 });
    expect(Object.keys(hook.run.linesSampled).sort()).toEqual(["mutated", "total"]);

    const pretty = await runAsync(["--dry-run", "--context", "hook"], r.dir, repoEnv(r));
    expect(pretty.stdout).toContain("sampled 25 of 40 lines");
    const full = await runAsync(["--dry-run", "main...feature"], r.dir, repoEnv(r));
    expect(full.stdout).not.toContain("sampled ");
  });

  it("TC-MUT-038 hook-mode cap is 25", async () => {
    const d = await dry(linesFixture(), ["--context", "hook"]);
    expect(d.run.dispatch.length).toBeLessThanOrEqual(25);
  });

  it("TC-MUT-043 the seed and selection do not depend on the repository path", async () => {
    const r = linesFixture();
    const copy = mkdtempSync(join(tmpdir(), "wf-seed-"));
    dirs.push(copy);
    cpSync(r.dir, join(copy, "elsewhere", "repo"), { recursive: true });
    const a = await dry(r, ["main...feature", "--max-mutants", "7"]);
    const b = await dry(
      r,
      ["main...feature", "--max-mutants", "7"],
      join(copy, "elsewhere", "repo"),
    );
    expect(b.run.seed).toBe(a.run.seed);
    expect(b.run.dispatch.map((id) => b.mutants.find((m) => m.id === id)?.fingerprint)).toEqual(
      a.run.dispatch.map((id) => a.mutants.find((m) => m.id === id)?.fingerprint),
    );
    const seeded = await dry(r, ["main...feature", "--seed", "42"]);
    expect(seeded.run.seed).toBe(42);
  });

  it("TC-MUT-076 every reported mutant's anchor overlaps a changed line", async () => {
    const r = repo({
      base: {
        "src/a.ts":
          "export function f(a: number, b: number) {\n  if (a > b) {\n    return a * 2;\n  }\n  return b - 1;\n}\n",
      },
      head: {
        "src/a.ts":
          "export function f(a: number, b: number) {\n  if (a >= b) {\n    return a * 2;\n  }\n  return b - 2;\n}\n",
        "src/new.js": "export const g = (x) => x > 0 && x < 10;\n",
      },
      worktree: {
        "src/a.ts":
          "export function f(a: number, b: number) {\n  if (a >= b) {\n    return a * 3;\n  }\n  return b - 2;\n}\n",
      },
    });
    for (const args of [["main...feature"], []]) {
      const d = await dry(r, args);
      const scope = scopeOf(r, { range: args[0] ?? null });
      expect(d.mutants.length).toBeGreaterThan(0);
      for (const m of d.mutants) {
        const lines = scope.scope.files.find((f) => f.path === m.file)?.lines ?? [];
        expect(
          lines.some((l) => l >= m.anchor.line && l <= m.anchor.endLine),
          JSON.stringify(m),
        ).toBe(true);
      }
    }
  });
});

describe("dry-run and doctor surfaces", () => {
  it("--dry-run lists mutants and exits 0; doctor --mutants adds the list; neither runs tests", async () => {
    const r = repo({
      base: { "src/a.js": "export const f = (a) => a;\n" },
      head: {
        "src/a.js": "export const f = (a) => a > 1;\n",
      },
    });
    const text = await runAsync(["--dry-run", "main...feature"], r.dir, repoEnv(r));
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("wouldfail dry run: nothing is executed");
    expect(text.stdout).toMatch(/m\d+ +L1:\d+ +boundary +> +-> +>= +\[would run\]/);
    const doctor = await runAsync(["doctor", "main...feature", "--mutants"], r.dir, repoEnv(r));
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain("in scope:");
    expect(doctor.stdout).toContain("boundary");
    const plain = await runAsync(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(plain.stdout).not.toContain("would run");
    const agent = await runAsync(
      ["--dry-run", "--format", "agent", "main...feature"],
      r.dir,
      repoEnv(r),
    );
    expect(agent.code).toBe(2);
    expect(agent.stderr).toContain("WF-E201");
  });

  it("TC-SCP-013 TC-SCP-047 P2-W3 / P2-W6 a changed source file that does not parse is WF-E322, exit 3, never a skip", async () => {
    const r = repo({
      base: { "README.md": "x\n" },
      head: {
        "src/bad.ts": "export function (\n",
        "src/ok.ts": "export const f = (a: number) => a > 1;\n",
      },
    });
    for (const format of ["pretty", "json"]) {
      const result = await runAsync(
        ["--dry-run", "--format", format, "main...feature"],
        r.dir,
        repoEnv(r),
      );
      expect(result.code).toBe(3);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("WF-E322");
      expect(result.stderr).toContain("src/bad.ts could not be parsed");
    }
    const doctor = await runAsync(["doctor", "main...feature", "--mutants"], r.dir, repoEnv(r));
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toMatch(/src\/bad\.ts {2}not mutated: parse error: .+\(\d+:\d+\)/);
  });

  it("TC-MUT-095 TC-MUT-097 P2-W1 / P2-W2 pretty output names skipped lines, files without mutants and exclusions", async () => {
    const r = repo({
      base: { "README.md": "x\n" },
      head: {
        "src/a.js": 'export function f(a) {\n  console.log("n", a + 1);\n  return a > 1;\n}\n',
        "src/log.js": 'export function g(a) {\n  console.log("only", a);\n}\n',
        "src/x.config.js": "export default { a: 1 };\n",
      },
    });
    const text = await runAsync(["--dry-run", "main...feature"], r.dir, repoEnv(r));
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("src/a.js  1 changed line(s) skipped (logging): L2");
    expect(text.stdout).toContain("src/log.js  no mutants: skipped: logging");
    expect(text.stdout).toContain("src/x.config.js  excluded: config");
    const json = (await dry(r, ["main...feature"])) as DryRun & {
      unmutated: Array<{ path: string; reason: string }>;
      run: { linesSkipped: Record<string, number> };
    };
    expect(json.unmutated).toEqual([{ path: "src/log.js", reason: "skipped: logging" }]);
    expect(json.run.linesSkipped).toEqual({ logging: 2 });
  });

  it("review m1: an uncommitted out-of-scope edit leaves the seed alone; an in-scope test edit reseeds", async () => {
    const r = repo({
      base: { "README.md": "x\n", "test/a.test.js": "t\n" },
      head: { "src/a.js": "export const f = (a) => a > 1;\n" },
    });
    const seed = async () => (await dry(r, [])).run.seed;
    const before = await seed();
    writeFileSync(join(r.dir, "README.md"), "edited\n");
    expect(await seed()).toBe(before);
    writeFileSync(join(r.dir, "test", "a.test.js"), "edited\n");
    expect(await seed()).not.toBe(before);
  });

  it("review m2: --include-fingerprints with an absolute path never echoes it", async () => {
    const r = repo({
      base: { "README.md": "x\n" },
      head: { "src/a.js": "export const f = (a) => a > 1;\n" },
    });
    const missing = join(r.dir, "nested", "missing.txt");
    const result = await runAsync(
      ["--dry-run", "--include-fingerprints", missing, "main...feature"],
      r.dir,
      repoEnv(r),
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot read nested/missing.txt");
    expect(result.stderr).not.toContain(r.dir);
  });

  it("an unmeasurable change is an error in --dry-run too, never a plan (R-WD1)", async () => {
    const head = Object.fromEntries(
      Array.from({ length: 201 }, (_, i) => [
        `src/f${String(i).padStart(3, "0")}.js`,
        "export const x = 1;\n",
      ]),
    );
    const r = repo({ base: { "README.md": "x\n" }, head });
    const result = await runAsync(["--dry-run", "main...feature"], r.dir, repoEnv(r));
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("WF-E318");
  });
});

describe("diff settings", () => {
  it("TC-DIF-030 user diff settings cannot shift changed-line numbers", async () => {
    const spec: FixtureSpec = {
      base: { "src/a.js": "a\nb\nc\n\nd\ne\nf\ng\n" },
      head: { "src/a.js": "A\nb\nc\n\nd\ne\nF\ng\n" },
    };
    const clean = scopeOf(repo(spec), { range: "main...feature" });
    expect(clean.scope.files.find((f) => f.path === "src/a.js")?.lines).toEqual([1, 7]);
    const hostile = repo({
      ...spec,
      gitconfig: "[diff]\n\tinterHunkContext = 10\n\tsuppressBlankEmpty = true\n",
    });
    const viaRepo = scopeOf(hostile, { range: "main...feature" });
    expect(viaRepo.scope.files.find((f) => f.path === "src/a.js")?.lines).toEqual([1, 7]);
    const user = repo(spec);
    cpSync(join(hostile.dir, ".git", "config"), join(user.home, ".gitconfig"));
    expect(scopeOf(user, { range: "main...feature" }).scope.files[0]?.lines).toEqual([1, 7]);
  });
});
