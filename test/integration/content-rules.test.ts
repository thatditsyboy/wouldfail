// Phase 1 delta review B3 (R-WD6) and R-WD5: content the change writes into a source file cannot
// drop it out of scope silently, and the hook's local-branch fallback is visible.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Context } from "../../src/core/types.ts";
import { errorBlocks } from "../harness/diagnostics.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { runAsync, runInProcess } from "../harness/run-cli.ts";
import { linesOf, repoEnv, scopeOf, skippedMap } from "../harness/scope.ts";

const repos: FixtureRepo[] = [];
function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

const branch = { range: "main...feature" } as const;
const contexts: readonly Context[] = ["cli", "hook", "action"];
const base = "export function add(a: number) {\n  return a + 1;\n}\n";
const body = "export function add(a: number) {\n  return a + 2;\n}\n";

/** The six routes of the delta review, as the head version of `src/a.ts`. */
const routes: ReadonlyArray<
  readonly [string, string | Buffer, "in-scope" | "WF-E319" | "WF-E320"]
> = [
  ["@generated marker", `// @generated\n${body}`, "in-scope"],
  ["DO NOT EDIT marker", `// DO NOT EDIT\n${body}`, "in-scope"],
  ["minified comment line", `${body}// ${"x".repeat(1100)}\n`, "in-scope"],
  [
    "NUL byte",
    Buffer.concat([Buffer.from(`${body}// a`), Buffer.from([0]), Buffer.from(" b\n")]),
    "WF-E319",
  ],
  [
    "0xFF byte",
    Buffer.concat([Buffer.from(`${body}// a`), Buffer.from([0xff]), Buffer.from(" b\n")]),
    "WF-E319",
  ],
  [
    "1.1 MB comment",
    `${body}${"// filler filler filler filler filler\n".repeat(30_000)}`,
    "WF-E320",
  ],
];

describe("R-WD6 a file that is source at base stays visible whatever its head content", () => {
  it.each(routes)("%s: committed, in CLI, hook and Action", async (_name, head, outcome) => {
    const r = repo({ base: { "src/a.ts": base }, head: { "src/a.ts": head } });
    for (const context of contexts) {
      const run = scopeOf(r, { ...branch, context });
      const finding = run.scope.findings.find((f) => f.path === "src/a.ts");
      expect(finding, context).toMatchObject({ rule: "T08", severity: "error" });
      if (outcome === "in-scope") {
        // In scope with its changed lines (the `return a + 2` line, wherever it now sits).
        expect(linesOf(run, "src/a.ts")?.length ?? 0, context).toBeGreaterThan(0);
        expect(run.scope.unmeasurable).toEqual([]);
      } else {
        expect(run.scope.unmeasurable).toEqual([{ path: "src/a.ts", code: outcome }]);
      }
    }
    // In scope, the run goes on to execution; with no test runner it is WF-E303, never a pass.
    const cli =
      outcome === "in-scope"
        ? await runAsync(["main...feature"], r.dir, repoEnv(r))
        : runInProcess(["main...feature"], r.dir, repoEnv(r));
    expect(cli.code).toBe(3);
    if (outcome !== "in-scope") {
      expect(errorBlocks(cli.stderr).map((b) => b.code)).toEqual([outcome]);
    }
  });

  it.each(routes)("%s: uncommitted in the working tree (CLI and hook)", (_name, head, outcome) => {
    const r = repo({ base: { "src/a.ts": base } });
    writeFileSync(join(r.dir, "src/a.ts"), head);
    for (const context of ["cli", "hook"] as const) {
      const run = scopeOf(r, { context });
      expect(
        run.scope.findings.some((f) => f.path === "src/a.ts" && f.severity === "error"),
        context,
      ).toBe(true);
      expect(
        run.scope.files.some((f) => f.path === "src/a.ts") || run.scope.unmeasurable.length > 0,
      ).toBe(true);
      expect(
        outcome === "in-scope" ? run.scope.unmeasurable : run.scope.unmeasurable.map((u) => u.code),
      ).toEqual(outcome === "in-scope" ? [] : [outcome]);
    }
  });

  it("a file already generated, binary or minified at base stays excluded, with no finding", () => {
    const r = repo({
      base: { "src/gen.ts": `// @generated\n${base}`, "src/min.js": `${"x".repeat(1500)}\n` },
      head: { "src/gen.ts": `// @generated\n${body}`, "src/min.js": `${"y".repeat(1500)}\n` },
    });
    const run = scopeOf(r, branch);
    expect(skippedMap(run)).toEqual({ "src/gen.ts": "generated", "src/min.js": "minified" });
    expect(run.scope.findings).toEqual([]);
  });

  it("doctor names the file and the code", () => {
    const r = repo({ base: { "src/a.ts": base }, head: { "src/a.ts": routes[3]?.[1] ?? "" } });
    const doctor = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain("cannot measure: src/a.ts (WF-E319)");
    expect(doctor.stdout).toMatch(/T08 error: src\/a\.ts: this change makes src\/a\.ts binary/);
  });
});

describe("R-WD6 new files may be excluded by content, never silently", () => {
  it.each(routes)(
    "%s in a new file under a source directory: excluded visibly with a T08 warn",
    (_name, head) => {
      const r = repo({ base: { "src/a.ts": base }, head: { "src/new.ts": head } });
      const run = scopeOf(r, branch);
      const reason = skippedMap(run)["src/new.ts"];
      expect(reason).toMatch(/generated|minified|binary|encoding|too-large/);
      expect(run.scope.findings).toContainEqual(
        expect.objectContaining({ path: "src/new.ts", severity: "warn" }),
      );
      expect(run.scope.unmeasurable).toEqual([]);
      const doctor = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
      expect(doctor.stdout).toMatch(new RegExp(`src/new\\.ts\\s+excluded: ${reason}`));
    },
  );

  it("a generated new file outside any source directory gets no finding", () => {
    const r = repo({
      base: { "docs/readme.txt": "x\n" },
      head: { "gen/api.ts": `// @generated\n${body}` },
    });
    const run = scopeOf(r, branch);
    expect(skippedMap(run)).toEqual({ "gen/api.ts": "generated" });
    expect(run.scope.findings).toEqual([]);
  });
});

describe("R-WD5 the hook's local-branch fallback is visible", () => {
  it("no remote default ref: the hook uses local main and says so with WF-W207", () => {
    const r = repo({ base: { "src/a.ts": base }, head: { "src/a.ts": body } });
    const run = scopeOf(r, { context: "hook", verbosity: "normal" });
    expect(run.range.defaultBranch).toBe("main");
    expect(run.log).toContain(
      "wouldfail: notice WF-W207: reduced trust: the base `main` is a local branch the agent can write",
    );
    expect(scopeOf(r, { verbosity: "normal" }).log).not.toContain("WF-W207");
  });

  it("with origin/main there is no notice", () => {
    const r = repo({
      base: { "src/a.ts": base },
      head: { "src/a.ts": body },
      setup: "git update-ref refs/remotes/origin/main main",
    });
    const run = scopeOf(r, { context: "hook", verbosity: "normal" });
    expect(run.range.defaultBranch).toBe("origin/main");
    expect(run.log).not.toContain("WF-W207");
  });
});
