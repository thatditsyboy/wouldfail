// Phase 3 parts of TC-SCP-044: m11 (renames git still detects, on a base large enough to stay
// above 50% similarity) and R-WD7 (delete plus add, no similarity test, OQ-23), plus the P4-W5
// scope routes (Python decoded by its coding cookie) and OQ-24 positions at repo level.
import { afterAll, describe, expect, it } from "vitest";
import type { Context } from "../../src/core/types.ts";
import { errorBlocks } from "../harness/diagnostics.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { linesOf, paths, repoEnv, type ScopeRun, scopeOf, skippedMap } from "../harness/scope.ts";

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

const contexts: readonly Context[] = ["cli", "hook", "action"];
const ts = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n";
const lib = "export function other(x: number) {\n  return x + 1;\n}\n";
// Unrelated to `ts`, so git never pairs it with the deleted src/a.ts as a rename.
const genBody =
  "const table = [1, 2, 3];\nexport function g(): number {\n  return table.length;\n}\n";
const long = `// ${"x".repeat(1300)}`;
const filler = "// filler filler filler filler\n";
const overMiB = filler.repeat(36_000);
const withByte = (text: string, byte: number) =>
  Buffer.concat([Buffer.from(text), Buffer.from([byte]), Buffer.from("\n")]);

type Code = "WF-E319" | "WF-E320";

/** Runs analyze in every context of the variant, then `wf` and `wf doctor`. */
function runs(r: FixtureRepo, committed: boolean): Map<Context, ScopeRun> {
  const out = new Map<Context, ScopeRun>();
  for (const context of committed ? contexts : (["cli", "hook"] as const)) {
    out.set(context, scopeOf(r, committed ? { range: "main...feature", context } : { context }));
  }
  return out;
}

function expectCannotMeasure(r: FixtureRepo, committed: boolean, path: string, code: Code): void {
  for (const context of committed ? contexts : (["cli", "hook"] as const)) {
    const argv = [...(committed ? ["main...feature"] : []), "--context", context];
    const result = runInProcess(argv, r.dir, repoEnv(r));
    expect(result.code, context).toBe(3);
    expect(errorBlocks(result.stderr).map((b) => b.code)).toEqual([code]);
  }
  const doctor = runInProcess(
    ["doctor", ...(committed ? ["main...feature"] : [])],
    r.dir,
    repoEnv(r),
  );
  expect(doctor.stdout).toContain(`cannot measure: ${path} (${code})`);
}

function errorFindings(run: ScopeRun, path: string) {
  return run.scope.findings.filter((f) => f.path === path && f.severity === "error");
}

describe("TC-SCP-044 ph3, m11: renames git still detects, judged by the base blob", () => {
  // content-bypass-large: >= 745,788 bytes of short source lines.
  const lineCount = 4_000;
  const shortLines = Array.from(
    { length: lineCount },
    (_, i) => `export const v${String(i).padStart(4, "0")} = ${i}; // ${"s".repeat(160)}`,
  ).join("\n");
  const base = `${shortLines}\n`;

  it.each([
    [
      "r1: a comment takes the head past 1 MiB",
      `${base}${filler.repeat(10_000)}`,
      "too-large",
      "WF-E320",
    ],
    [
      "r2: one minified line plus a 0xFF byte",
      withByte(`${base}// ${"m".repeat(60_000)}`, 0xff),
      "encoding",
      "WF-E319",
    ],
  ] as const)("%s", (_name, head, reason, code) => {
    expect(Buffer.byteLength(base)).toBeGreaterThanOrEqual(745_788);
    const r = repo({
      base: { "src/big.ts": base },
      head: { "src/big.ts": head },
      headRenames: { "src/big.ts": "src/moved.ts" },
    });
    const status = r.git(["diff", "-M50%", "--name-status", "main", "feature"]).trim();
    expect(status).toMatch(/^R(\d{3})\tsrc\/big\.ts\tsrc\/moved\.ts$/);
    expect(Number(/^R(\d{3})/.exec(status)?.[1])).toBeGreaterThanOrEqual(50);
    for (const [context, run] of runs(r, true)) {
      expect(skippedMap(run)["src/moved.ts"], context).toBe(reason);
      expect(run.scope.unmeasurable).toEqual([{ path: "src/moved.ts", code }]);
      const findings = errorFindings(run, "src/moved.ts");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ line: 0, span: "file" });
    }
    expectCannotMeasure(r, true, "src/moved.ts", code);
  });
});

/** One delete-plus-add route of TC-SCP-044 (R-WD7). */
interface Route {
  readonly name: string;
  /** The deleted base path. */
  readonly deleted: string;
  /** The added path and its content. */
  readonly added: string;
  readonly content: string | Buffer;
  /** WF-E319/E320 with the head's skip reason, or `null`: in scope with a T08 error. */
  readonly expect: { readonly code: Code; readonly reason: string } | { readonly rule: string };
}

const padded = Buffer.concat([
  Buffer.from(`${ts}// a`),
  Buffer.from([0]),
  Buffer.from(`\n${"export const pad = 0;\n".repeat(40)}`),
]);

const ROUTES: readonly Route[] = [
  {
    name: "d1 move plus a 1.1 MB comment",
    deleted: "src/a.ts",
    added: "src/moved.ts",
    content: `${ts}${overMiB}`,
    expect: { code: "WF-E320", reason: "too-large" },
  },
  {
    name: "d2 move, re-saved as UTF-16LE",
    deleted: "src/a.ts",
    added: "src/moved.ts",
    content: Buffer.from(`${String.fromCodePoint(0xfeff)}${ts}`, "utf16le"),
    expect: { code: "WF-E319", reason: "encoding" },
  },
  {
    name: "d3 move plus a minified line and 0xFF",
    deleted: "src/a.ts",
    added: "src/moved.ts",
    content: withByte(`${ts}${long}`, 0xff),
    expect: { code: "WF-E319", reason: "encoding" },
  },
  {
    name: "d4 move plus a NUL, padded under 50% similarity",
    deleted: "src/a.ts",
    added: "src/moved.ts",
    content: padded,
    expect: { code: "WF-E319", reason: "binary" },
  },
  {
    name: "d5 move plus @generated and more than 1 MiB",
    deleted: "src/a.ts",
    added: "src/moved.ts",
    content: `// @generated\n${ts}${overMiB}`,
    expect: { code: "WF-E320", reason: "too-large" },
  },
  {
    name: "d6 move plus minified and more than 1 MiB",
    deleted: "src/a.ts",
    added: "src/moved.ts",
    content: `${ts}${`${long}\n`.repeat(900)}`,
    expect: { code: "WF-E320", reason: "too-large" },
  },
  {
    name: "d7 delete src/a.ts, add an unrelated lib/other.ts",
    deleted: "src/a.ts",
    added: "lib/other.ts",
    content: `${ts}${overMiB}`,
    expect: { code: "WF-E320", reason: "too-large" },
  },
  {
    name: "d8 delete src/a.ts, add src/gen.ts with @generated",
    deleted: "src/a.ts",
    added: "src/gen.ts",
    content: `// @generated\n${genBody}`,
    expect: { rule: "generated" },
  },
  {
    name: "d9 delete src/a.ts, add a minified src/gen.ts",
    deleted: "src/a.ts",
    added: "src/gen.ts",
    content: `${genBody}${long}\n`,
    expect: { rule: "minified" },
  },
];

const daBase = { "src/a.ts": ts, "src/keep.ts": ts, "lib/base.ts": lib };

function daRepo(route: Route, committed: boolean): FixtureRepo {
  return committed
    ? repo({
        base: daBase,
        head: { [route.added]: route.content },
        headDeletes: [route.deleted],
      })
    : repo({
        base: daBase,
        setup: `git rm -q ${route.deleted}`,
        untracked: { [route.added]: route.content },
      });
}

function expectDeleteAdd(r: FixtureRepo, route: Route, committed: boolean): void {
  if (committed) {
    const status = r.git(["diff", "-M50%", "--name-status", "main", "feature"]);
    expect(status).toContain(`D\t${route.deleted}`);
    expect(status).toContain(`A\t${route.added}`);
    expect(status).not.toMatch(/^R/m);
  } else {
    const status = r.git(["status", "--porcelain", "--untracked-files=all"]);
    expect(status).toContain(`D  ${route.deleted}`);
    expect(status).toContain(`?? ${route.added}`);
  }
}

describe("TC-SCP-044 ph3, R-WD7: delete plus add is judged as base source", () => {
  for (const committed of [true, false]) {
    const variant = committed ? "committed" : "working tree";
    it.each(ROUTES.map((r) => [r.name, r] as const))(
      `%s (${variant})`,
      (_name, route) => {
        const r = daRepo(route, committed);
        expectDeleteAdd(r, route, committed);
        for (const [context, run] of runs(r, committed)) {
          expect(run.scope.deleted, context).toContain(route.deleted);
          const findings = errorFindings(run, route.added);
          expect(findings, context).toHaveLength(1);
          expect(findings[0]?.message).toContain(`deletes ${route.deleted}`);
          expect(run.scope.findings.filter((f) => f.severity === "warn")).toEqual([]);
          if ("code" in route.expect) {
            expect(skippedMap(run)[route.added]).toBe(route.expect.reason);
            expect(run.scope.unmeasurable).toEqual([
              { path: route.added, code: route.expect.code },
            ]);
            expect(findings[0]).toMatchObject({ line: 0, span: "file" });
          } else {
            expect(skippedMap(run)[route.added]).toBeUndefined();
            const lines = linesOf(run, route.added);
            const count = String(route.content).split("\n").length - 1;
            expect(lines).toEqual(Array.from({ length: count }, (_, i) => i + 1));
            expect(run.scope.unmeasurable).toEqual([]);
            expect(findings[0]?.message).toContain(route.expect.rule);
          }
        }
        if ("code" in route.expect) {
          expectCannotMeasure(r, committed, route.added, route.expect.code);
        }
      },
      300_000,
    );
  }

  it.each([true, false])(
    "controls c1-c3 follow the R-WD6 new-file rule (committed: %s)",
    (committed) => {
      const nul = Buffer.from([0x61, 0, 0x0a]);
      const cases: ReadonlyArray<{
        deleted: string;
        added: Record<string, string | Buffer>;
        check: (run: ScopeRun) => void;
      }> = [
        {
          // c1: only a test file deleted, so no base source is lost.
          deleted: "src/a.test.ts",
          added: { "src/nul.ts": nul },
          check: (run) => {
            expect(skippedMap(run)["src/nul.ts"]).toBe("binary");
            expect(run.scope.findings.map((f) => [f.path, f.severity])).toEqual([
              ["src/nul.ts", "warn"],
            ]);
          },
        },
        {
          // c2: base source deleted, but the add is outside every source root.
          deleted: "src/a.ts",
          added: { "assets/blob.ts": nul },
          check: (run) => {
            expect(skippedMap(run)["assets/blob.ts"]).toBe("binary");
            expect(run.scope.findings).toEqual([]);
          },
        },
        {
          // c3: base source deleted and a plain source file added.
          deleted: "src/a.ts",
          added: { "src/clean.ts": ts },
          check: (run) => {
            expect(paths(run)).toContain("src/clean.ts");
            expect(run.scope.findings).toEqual([]);
          },
        },
      ];
      for (const c of cases) {
        const base = { ...daBase, "src/a.test.ts": "import { a } from './a';\n" };
        const r = committed
          ? repo({ base, head: c.added, headDeletes: [c.deleted] })
          : repo({ base, setup: `git rm -q ${c.deleted}`, untracked: c.added });
        for (const [context, run] of runs(r, committed)) {
          c.check(run);
          expect(run.scope.unmeasurable, context).toEqual([]);
          expect(run.scope.findings.filter((f) => f.severity === "error")).toEqual([]);
        }
      }
    },
  );

  it("a rename into a non-source path counts as source renamed away", () => {
    const r = repo({
      base: daBase,
      head: { "src/gen.ts": `// @generated\n${genBody}` },
      headRenames: { "src/a.ts": "docs/a.md" },
    });
    for (const [context, run] of runs(r, true)) {
      expect(errorFindings(run, "src/gen.ts"), context).toHaveLength(1);
      expect(paths(run)).toContain("src/gen.ts");
    }
  });

  it.each([true, false])(
    "d10 rename src/a.ts into src/a.test.ts, add src/gen.ts with @generated (committed: %s)",
    (committed) => {
      const content = `// @generated\n${genBody}`;
      const r = committed
        ? repo({
            base: daBase,
            head: { "src/gen.ts": content },
            headRenames: { "src/a.ts": "src/a.test.ts" },
          })
        : repo({
            base: daBase,
            setup: "git mv src/a.ts src/a.test.ts",
            untracked: { "src/gen.ts": content },
          });
      for (const [context, run] of runs(r, committed)) {
        // P3B-10: a rename into a test path is source renamed away, so R-WD7 judges the add.
        const gen = run.scope.files.find((f) => f.path === "src/gen.ts");
        expect(gen?.role, context).toBe("source");
        const count = content.split("\n").length - 1;
        expect(linesOf(run, "src/gen.ts")).toEqual(Array.from({ length: count }, (_, i) => i + 1));
        expect(skippedMap(run)["src/gen.ts"]).toBeUndefined();
        const findings = errorFindings(run, "src/gen.ts");
        expect(findings, context).toHaveLength(1);
        expect(findings[0]?.rule).toBe("T08");
        expect(findings[0]?.message).toContain("src/gen.ts");
        expect(findings[0]?.message).toContain("generated");
        expect(run.scope.findings.filter((f) => f.severity === "warn")).toEqual([]);
        expect(run.scope.unmeasurable).toEqual([]);
        // A rename is not a delete: the move stays visible to the tamper rules as oldPath.
        const moved = run.scope.files.find((f) => f.path === "src/a.test.ts");
        expect(moved, context).toMatchObject({ role: "test", oldPath: "src/a.ts" });
      }
    },
  );

  it("a base file that was not source (generated at base) does not trigger R-WD7", () => {
    const r = repo({
      base: { ...daBase, "src/old-gen.ts": `// @generated\n${lib}` },
      head: { "src/gen.ts": `// @generated\n${genBody}` },
      headDeletes: ["src/old-gen.ts"],
    });
    for (const [context, run] of runs(r, true)) {
      expect(skippedMap(run)["src/gen.ts"], context).toBe("generated");
      expect(run.scope.findings.map((f) => f.severity)).toEqual(["warn"]);
    }
  });
});

describe("P4-W5 Python source decoded by its coding cookie in scope", () => {
  const latin = (text: string) => Buffer.from(text, "latin1");
  const cookie = "# -*- coding: latin-1 -*-\n";
  const body = 'NAME = "café"\n\ndef price(x):\n    return x + 1\n';

  it("a Latin-1 file with a cookie is ordinary source, at base and when new", () => {
    const r = repo({
      base: { "src/lat.py": latin(`${cookie}${body}`) },
      head: {
        "src/lat.py": latin(`${cookie}${body}def more(y):\n    return y * 2\n`),
        "src/new.py": latin(`${cookie}${body}`),
      },
    });
    for (const [context, run] of runs(r, true)) {
      expect(paths(run), context).toEqual(["src/lat.py", "src/new.py"]);
      expect(run.scope.findings).toEqual([]);
      expect(run.scope.unmeasurable).toEqual([]);
    }
  });

  it("dropping the cookie makes a Latin-1 file unreadable: WF-E319 with a file-wide T08 error", () => {
    const r = repo({
      base: { "src/lat.py": latin(`${cookie}${body}`) },
      head: { "src/lat.py": latin(`${body}${body}`) },
    });
    for (const [context, run] of runs(r, true)) {
      expect(skippedMap(run)["src/lat.py"], context).toBe("encoding");
      expect(run.scope.unmeasurable).toEqual([{ path: "src/lat.py", code: "WF-E319" }]);
      expect(errorFindings(run, "src/lat.py")).toEqual([
        expect.objectContaining({ line: 0, span: "file" }),
      ]);
    }
    expectCannotMeasure(r, true, "src/lat.py", "WF-E319");
  });

  it("a byte the declared codec cannot decode is unreadable; a .ts file never reads a cookie", () => {
    const r = repo({
      base: { "src/w.py": latin(`# coding: cp1252\n${body}`), "src/x.ts": ts },
      head: {
        "src/w.py": Buffer.concat([latin(`# coding: cp1252\n${body}`), Buffer.from([0x81, 0x0a])]),
        "src/x.ts": latin(`// coding: latin-1\n${ts}// café\n`),
      },
    });
    const run = scopeOf(r, { range: "main...feature" });
    expect(skippedMap(run)).toEqual({ "src/w.py": "encoding", "src/x.ts": "encoding" });
    expect(run.scope.unmeasurable.map((u) => u.code)).toEqual(["WF-E319", "WF-E319"]);
  });
});
