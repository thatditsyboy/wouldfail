// SCP: classification (06a; FR-04, FR-05, FR-06, 02 §2.2.3).
import { afterAll, describe, expect, it } from "vitest";
import type { ConfigValue } from "../../src/config/schema.ts";
import type { DiffFile } from "../../src/core/types.ts";
import { type ContentSource, classify } from "../../src/scope/classify.ts";
import { expectNoRunner } from "../harness/doctor.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { paths, repoEnv, scopeOf, skippedMap } from "../harness/scope.ts";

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
const src = "export const x = 1;\n";
const role = (run: ReturnType<typeof scopeOf>, path: string) =>
  run.scope.files.find((f) => f.path === path)?.role;

/** `scope-patterns`: one changed file per default test pattern, plus non-test neighbours. */
const scopePatterns: FixtureSpec = {
  base: { "keep.ts": src },
  head: {
    "src/a.test.ts": src,
    "src/b.spec.js": src,
    "src/__tests__/a.ts": src,
    "src/x.test.ts": src,
    "checks/a.ts": src,
    "src/lib.ts": src,
  },
};

describe("roles", () => {
  it("TC-SCP-001 JS/TS test patterns are role test and never mutable", () => {
    const run = scopeOf(repo(scopePatterns), branch);
    for (const path of ["src/a.test.ts", "src/b.spec.js", "src/__tests__/a.ts", "src/x.test.ts"]) {
      expect(role(run, path)).toBe("test");
      expect(run.scope.files.find((f) => f.path === path)?.mutable).toBe(false);
    }
    expect(role(run, "src/lib.ts")).toBe("source");
    expect(role(run, "checks/a.ts")).toBe("source");
  });

  it("TC-SCP-002 Python test patterns are role test", () => {
    const run = scopeOf(
      repo({
        base: { "keep.py": "x = 1\n" },
        head: {
          // PE-56, PE-57: a helper under tests/ that no runner collects by name is test only when
          // a collected test mentions it and nothing else does; here pkg/test_a.py imports it.
          "pkg/test_a.py": "from tests.unit import helpers\n",
          "pkg/a_test.py": "x = 1\n",
          "tests/unit/helpers.py": "x = 1\n",
          // Fail closed: a helper nothing mentions stays source, and is measured.
          "tests/unit/other.py": "x = 1\n",
          "conftest.py": "x = 1\n",
          "pkg/sub/conftest.py": "x = 1\n",
          "pkg/core.py": "x = 1\n",
        },
      }),
      branch,
    );
    for (const path of [
      "pkg/test_a.py",
      "pkg/a_test.py",
      "tests/unit/helpers.py",
      "conftest.py",
      "pkg/sub/conftest.py",
    ]) {
      expect(role(run, path)).toBe("test");
    }
    expect(role(run, "pkg/core.py")).toBe("source");
    expect(role(run, "tests/unit/other.py")).toBe("source");
    expect(run.scope.files.find((f) => f.path === "tests/unit/other.py")?.mutable).toBe(true);
  });

  it("TC-SCP-003 testPatterns replaces the defaults", () => {
    const r = repo({
      ...scopePatterns,
      head: { ...scopePatterns.head, "wouldfail.config.json": '{"testPatterns": ["checks/**"]}\n' },
    });
    const run = scopeOf(r, branch);
    expect(role(run, "checks/a.ts")).toBe("test");
    expect(role(run, "src/x.test.ts")).toBe("source");
  });

  it("TC-SCP-015 policy and config files are role config, never mutated", () => {
    const policy = [
      "wouldfail.config.json",
      "pyproject.toml",
      "setup.cfg",
      "tox.ini",
      ".coveragerc",
      "pytest.ini",
      "vitest.config.ts",
      "vitest.workspace.ts",
      "jest.config.js",
      "package.json",
      "packages/web/package.json",
      ".nycrc.json",
      ".c8rc",
      ".github/workflows/ci.yml",
      ".github/actions/setup/action.yml",
      ".claude/settings.json",
      ".codex/hooks.json",
      ".opencode/config.json",
      "AGENTS.md",
    ];
    const content = (path: string) =>
      path === "wouldfail.config.json" || path.endsWith(".json")
        ? "{}\n"
        : path === "pyproject.toml"
          ? "[project]\nname = 'x'\n"
          : "# x\n";
    const run = scopeOf(
      repo({
        base: { "keep.ts": src },
        head: Object.fromEntries(policy.map((p) => [p, content(p)])),
      }),
      branch,
    );
    for (const path of policy) {
      expect(role(run, path), path).toBe("config");
      expect(run.scope.files.find((f) => f.path === path)?.mutable).toBe(false);
    }
  });
});

describe("exclusions", () => {
  const exclusions: FixtureSpec = {
    base: { "keep.ts": src },
    head: {
      "node_modules/dep/index.js": src,
      "dist/out.js": src,
      "build/out.js": src,
      ".venv/lib/x.py": "x = 1\n",
      "venv/lib/x.py": "x = 1\n",
      "lib/site-packages/x.py": "x = 1\n",
      "src/types.d.ts": "export type T = 1;\n",
      "vite.config.ts": src,
      "db/migrations/001.py": "x = 1\n",
      "src/gen.ts": `// line 1\n// @generated by protoc\n${src}`,
      "src/edit.ts": `// 1\n// 2\n// 3\n// 4\n// DO NOT EDIT\n${src}`,
      "src/late.ts": `// 1\n// 2\n// 3\n// 4\n// 5\n// @generated, but on line 6\n${src}`,
      "src/ok.ts": src,
    },
  };

  it("TC-SCP-004 each default exclusion is skipped with its reason; a marker on line 6 is not", () => {
    const run = scopeOf(repo(exclusions), branch);
    expect(skippedMap(run)).toEqual({
      ".venv/lib/x.py": "dependency-dir",
      "build/out.js": "build-output",
      "db/migrations/001.py": "migration",
      "dist/out.js": "build-output",
      "lib/site-packages/x.py": "dependency-dir",
      "node_modules/dep/index.js": "dependency-dir",
      "src/edit.ts": "generated",
      "src/gen.ts": "generated",
      "src/types.d.ts": "declaration",
      "venv/lib/x.py": "dependency-dir",
      "vite.config.ts": "config",
    });
    expect(paths(run)).toEqual(["src/late.ts", "src/ok.ts"]);
  });

  it("TC-SCP-005 a changed vite.config.ts gives no mutable file and doctor prints excluded: config", () => {
    const r = repo(exclusions);
    const run = scopeOf(r, branch);
    expect(run.scope.files.some((f) => f.path === "vite.config.ts")).toBe(false);
    const doctor = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expectNoRunner(doctor);
    expect(doctor.stdout).toMatch(/vite\.config\.ts\s+excluded: config/);
  });

  it("TC-SCP-006 / TC-SCP-007 / TC-SCP-008 linguist attributes, minified and oversized files", () => {
    const longLine = "x".repeat(1500);
    const r = repo({
      base: { "keep.ts": src },
      gitattributes: "src/gen/** linguist-generated\nsrc/vendor/** linguist-vendored\n",
      head: {
        "src/gen/a.ts": src,
        "src/vendor/b.ts": src,
        "src/bundle.js": `${longLine}\n${longLine}\n`,
        "src/oneLong.ts": `${longLine}\n${Array.from({ length: 20 }, () => "const a = 1;").join("\n")}\n`,
        "src/huge.ts": `${"export const a = 1;\n".repeat(60_000)}`,
      },
    });
    expect(skippedMap(scopeOf(r, branch))).toEqual({
      "src/bundle.js": "minified",
      "src/gen/a.ts": "generated",
      "src/huge.ts": "too-large",
      "src/vendor/b.ts": "vendored",
    });
  });

  it("TC-SCP-009 exclude adds, include narrows; CLI flags are repeatable", () => {
    const r = repo({
      base: { "keep.ts": src },
      head: {
        "src/a.ts": src,
        "src/legacy/b.ts": src,
        "lib/c.ts": src,
        "wouldfail.config.json": '{"exclude": ["src/legacy/**"]}\n',
      },
    });
    expect(skippedMap(scopeOf(r, branch))).toEqual({ "src/legacy/b.ts": "excluded" });
    const flags = new Map<string, ConfigValue>([
      ["include", ["src/**"]],
      ["exclude", ["src/legacy/**", "lib/**"]],
    ]);
    expect(skippedMap(scopeOf(r, { ...branch, flags }))).toEqual({
      "lib/c.ts": "excluded",
      "src/legacy/b.ts": "excluded",
    });
    const narrow = new Map<string, ConfigValue>([["include", ["lib/**"]]]);
    expect(skippedMap(scopeOf(r, { ...branch, flags: narrow }))).toMatchObject({
      "src/a.ts": "not-included",
    });
    const cli = runInProcess(
      ["doctor", "main...feature", "--exclude", "lib/**", "--exclude", "src/a.ts"],
      r.dir,
      repoEnv(r),
    );
    expect(cli.stdout).toMatch(/lib\/c\.ts\s+excluded: excluded/);
    expect(cli.stdout).toMatch(/src\/a\.ts\s+excluded: excluded/);
  });

  it("TC-SCP-011 an unsupported language is listed as skipped and does not change the source scope", () => {
    const mixed = scopeOf(
      repo({ base: { "keep.ts": src }, head: { "main.go": "package main\n", "src/a.ts": src } }),
      branch,
    );
    const alone = scopeOf(repo({ base: { "keep.ts": src }, head: { "src/a.ts": src } }), branch);
    expect(skippedMap(mixed)).toEqual({ "main.go": "unsupported-language" });
    expect(mixed.scope.files).toEqual(alone.scope.files);
  });

  it("TC-DIF-016 more than 200 changed files: the first 200 by path order, the rest skipped: cap", () => {
    const head = Object.fromEntries(
      Array.from({ length: 205 }, (_, i) => [`src/f${String(i).padStart(3, "0")}.ts`, src]),
    );
    const run = scopeOf(repo({ base: { "keep.ts": src }, head }), branch);
    expect(run.scope.files).toHaveLength(200);
    expect(run.scope.skipped.filter((s) => s.reason === "cap").map((s) => s.path)).toEqual([
      "src/f200.ts",
      "src/f201.ts",
      "src/f202.ts",
      "src/f203.ts",
      "src/f204.ts",
    ]);
  });
});

describe("precedence (unit)", () => {
  const none: ContentSource = {
    read: () => new Map(),
    attributes: () => ({ base: new Map(), head: new Map() }),
    readBase: () => new Map(),
    baseSourceDirs: () => new Set(),
  };
  const file = (path: string): DiffFile => ({
    path,
    oldPath: null,
    status: "modified",
    mode: "100644",
    binary: false,
    changedLines: [1],
    untracked: false,
    invalidPath: false,
  });

  it("TC-SCP-014 first match wins in the 02 §2.2.3 order", () => {
    const result = classify(
      [
        "node_modules/x.test.js",
        "dist/a.test.js",
        "src/vitest.config.test.ts",
        "migrations/test_x.py",
      ].map(file),
      { testPatterns: null, include: ["**"], exclude: [] },
      none,
    );
    expect(skippedMapOf(result.skipped)).toEqual({ "node_modules/x.test.js": "dependency-dir" });
    expect(result.files.map((f) => [f.path, f.role])).toEqual([
      ["dist/a.test.js", "test"],
      ["migrations/test_x.py", "test"],
      ["src/vitest.config.test.ts", "test"],
    ]);
  });
});

function skippedMapOf(
  skipped: readonly { path: string; reason: string }[],
): Record<string, string> {
  return Object.fromEntries(skipped.map((s) => [s.path, s.reason]));
}
