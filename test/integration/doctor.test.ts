// `wouldfail doctor` in Phase 6 (FR-09, FR-116, W-08, M-09): N-W08-4 (fixed ports), N-W09-2
// (env names), TC-DOC-001/003/004 (inert, content, no script run), TC-DOC-009/010 (`--issue` and
// its redaction), TC-ERR-001d (WF-W204 / WF-W205 in the FR-103 shape), N-W21 (report-path).
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  droppedEnvNames,
  envNamesRead,
  envPassLine,
  findFixedPorts,
} from "../../src/cli/doctor-checks.ts";
import {
  collectTestSources,
  fixedPortNotice,
  runDoctor,
  runDoctorIssue,
  staleEquivalentNotice,
} from "../../src/cli/doctor-command.ts";
import { renderIssue } from "../../src/cli/doctor-issue.ts";
import { lastReportPath, renderReportPath } from "../../src/cli/report-path.ts";
import { schemaText } from "../../src/cli/schema.ts";
import { WouldfailError } from "../../src/core/errors.ts";
import { nodeTreeFs } from "../../src/core/fs-port.ts";
import { doctorRunners } from "../../src/core/pipeline.ts";
import { reportSchemaText } from "../../src/core/report-schema.ts";
import { buildReport, renderJson } from "../../src/report/index.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { SCENARIOS } from "../harness/scenarios.ts";
import { repoEnv, scopeOf } from "../harness/scope.ts";

const FR103 =
  /^wouldfail: (error|warning|notice) WF-[EW]\d{3}: .+\n {2}fix: {2}.+\n {2}docs: .+#wf-[ew]\d{3}\n$/;
const repos: FixtureRepo[] = [];
const temps: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
  for (const t of temps.splice(0)) {
    rmSync(t, { recursive: true, force: true });
  }
});

function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}

function doctor(r: FixtureRepo, issue = false) {
  let stdout = "";
  let stderr = "";
  const io = {
    stdout: (t: string) => {
      stdout += t;
    },
    stderr: (t: string) => {
      stderr += t;
    },
  };
  const analysis = scopeOf(r, { range: "main...feature" });
  const code = issue
    ? runDoctorIssue({ root: analysis.repo.root, gitDir: analysis.repo.gitDir }, null, io)
    : runDoctor(analysis, io, doctorRunners(analysis, nodeTreeFs));
  return { code, stdout, stderr };
}

const PORT_TEST = [
  'import { createServer } from "node:http";',
  "const server = createServer();",
  "server.listen(3000);",
  'test("x", () => fetch("http://localhost:4000/"));',
].join("\n");

describe("N-W08-4: the fixed-port check (WF-W204)", () => {
  it("finds fixed ports in JS and Python tests, never port 0", () => {
    expect(
      findFixedPorts([
        { path: "a.test.ts", text: PORT_TEST },
        { path: "b.test.ts", text: "server.listen(0); const port = 0;" },
        {
          path: "test_c.py",
          text: 'srv = HTTPServer(("localhost", 8000), H)\nsock.bind(("", 9000))',
        },
        { path: "d.test.ts", text: "const report = 100; const PORT_TIMEOUT = 5000;" },
      ]),
    ).toEqual([
      { path: "a.test.ts", line: 3, port: 3000 },
      { path: "a.test.ts", line: 4, port: 4000 },
      { path: "test_c.py", line: 1, port: 8000 },
      { path: "test_c.py", line: 2, port: 9000 },
    ]);
  });

  it("port-collision: one WF-W204 notice in the FR-103 shape naming the files (TC-ERR-001d)", () => {
    const r = repo({
      base: {
        "src/a.ts": "export const a = 1;\n",
        "test/server.test.ts": PORT_TEST,
        "wouldfail.config.json": '{ "cmd": "node --test" }\n',
      },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    const out = doctor(r);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(FR103);
    expect(out.stderr).toContain("WF-W204: tests bind fixed ports");
    expect(out.stderr).toContain("test/server.test.ts");
    expect(out.stderr).toContain('"concurrency": 1');
  });

  it("ts-vitest-basic shape: no notice, and doctor runs nothing (TC-DOC-001)", () => {
    const r = repo({
      base: {
        "src/a.ts": "export const a = 1;\n",
        "src/a.test.ts": 'import { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n',
        "package.json": JSON.stringify({
          scripts: { postinstall: "touch PWNED", test: "touch PWNED" },
          devDependencies: { vitest: "^3.2.0" },
        }),
        "node_modules/vitest/package.json": '{ "name": "vitest", "version": "3.2.4" }',
        "node_modules/vitest/vitest.mjs": 'throw new Error("doctor must not run the runner");\n',
      },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    const out = doctor(r);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toBe("");
    expect(out.stdout).toMatch(/^runner: vitest 3\.2\.4$/m);
    expect(r.git(["status", "--porcelain"])).toBe("");
  });

  it("WF-W205 in the FR-103 shape (TC-ERR-001d)", () => {
    expect(staleEquivalentNotice(["src/a.ts#boundary#00000001"])).toMatch(FR103);
    expect(staleEquivalentNotice([])).toBe("");
    expect(fixedPortNotice([])).toBe("");
  });
});

describe("TC-DOC-004: inert on an untrusted clone", () => {
  it("an executable config is WF-E209 (exit 2): nothing runs, no marker, no script", () => {
    const r = repo({
      base: {
        "src/a.ts": "export const a = 1;\n",
        "wouldfail.config.mjs":
          'import { writeFileSync } from "node:fs"; writeFileSync("PWNED", "x");\n',
        "package.json": JSON.stringify({
          scripts: { preinstall: "touch PWNED2", test: "touch PWNED3" },
        }),
      },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    const out = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("WF-E209");
    for (const marker of ["PWNED", "PWNED2", "PWNED3"]) {
      expect(existsSync(join(r.dir, marker))).toBe(false);
    }
  });
});

describe("TC-DOC-003: doctor content", () => {
  it("prints the repo root's name (never its absolute path), languages and in-scope files", () => {
    const r = repo({
      base: { "src/a.ts": "export const a = 1;\n", "app/b.py": "B = 1\n" },
      head: { "src/a.ts": "export const a = 2;\n", "app/b.py": "B = 2\n", "dist/x.js": "x\n" },
    });
    const out = doctor(r).stdout;
    expect(out).toContain(`repo:    ${r.dir.split("/").at(-1)} (git root`);
    expect(out).not.toContain(r.dir);
    expect(out).toContain("languages: py, ts");
    expect(out).toMatch(/src\/a\.ts {2}1 changed line\(s\)/);
  });
});

describe("collectTestSources", () => {
  it("reads test files only, and skips dependencies, dot-dirs and symlinks", () => {
    const root = mkdtempSync(join(tmpdir(), "wf-doctor-"));
    temps.push(root);
    for (const [path, text] of Object.entries({
      "src/a.test.ts": "a",
      "src/a.ts": "no",
      "tests/test_b.py": "b",
      "lib/__tests__/c.js": "c",
      "node_modules/x/x.test.js": "no",
      ".hidden/y.test.ts": "no",
    })) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    symlinkSync(join(root, "src/a.test.ts"), join(root, "src/link.test.ts"));
    expect(collectTestSources(root).map((s) => s.path)).toEqual([
      "lib/__tests__/c.js",
      "src/a.test.ts",
      "tests/test_b.py",
    ]);
  });
});

describe("N-W09-2: env names the tests read and the allowlist drops", () => {
  const sources = [
    {
      path: "db.test.ts",
      text: 'const url = process.env.DATABASE_URL; const r = process.env["MYAPP_REGION"]; process.env.PATH;',
    },
    { path: "test_x.py", text: 'os.environ.get("MYAPP_REGION"); os.getenv("UNSET_NAME")' },
  ];

  it("lists names only, sorted, and the exact env.pass line", () => {
    expect(envNamesRead(sources)).toEqual(["DATABASE_URL", "MYAPP_REGION", "PATH", "UNSET_NAME"]);
    const dropped = droppedEnvNames(
      ["PATH", "DATABASE_URL", "MYAPP_REGION", "HOME"],
      (name) => name === "PATH" || name === "HOME",
      sources,
    );
    expect(dropped).toEqual(["DATABASE_URL", "MYAPP_REGION"]);
    expect(envPassLine(dropped)).toBe('"env": { "pass": ["DATABASE_URL","MYAPP_REGION"] }');
  });
});

describe("m1: doctor shows repository text through the terminal channel", () => {
  it("a bidi control in a notice path or fingerprint is shown, never applied", () => {
    const rlo = String.fromCodePoint(0x202e);
    const zw = String.fromCodePoint(0x200b);
    const port = fixedPortNotice([{ path: `test/a${rlo}b.test.ts`, text: PORT_TEST }]);
    expect(port).toContain("WF-W204");
    expect(port).not.toContain(rlo);
    expect(port).toContain("\\u{202E}");
    const stale = staleEquivalentNotice([`src/a.ts#boundary#${zw}abc`]);
    expect(stale).not.toContain(zw);
    expect(stale).toContain("\\u{200B}");
  });
});

describe("TC-DOC-009 / TC-DOC-010: doctor --issue", () => {
  it("one Markdown block with every field after a failed run", () => {
    const r = repo({
      base: { "src/a.ts": "export const a = 1;\n", "package-lock.json": "{}" },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    const gitDir = scopeOf(r, { range: "main...feature" }).repo.gitDir;
    mkdirSync(join(gitDir, "wouldfail"), { recursive: true });
    const failed = buildReport((SCENARIOS["red-baseline"] as () => never)()).report;
    writeFileSync(lastReportPath(gitDir), renderJson(failed));
    const out = doctor(r, true);
    expect(out.code).toBe(0);
    expect(out.stdout.match(/^```/gm)).toHaveLength(2);
    for (const field of [
      "wouldfail: 0.0.0",
      `os/arch: ${process.platform}/${process.arch}`,
      `node: ${process.version}`,
      "python: none",
      "runner: vitest 3.2.4",
      "package manager: npm",
      "config: none (defaults)",
      "last run: verdict error, caught 0/0",
      "last code: WF-E306",
    ]) {
      expect(out.stdout).toContain(field);
    }
  });

  it("redacts: no home path, env value, source line or test output, whatever the inputs hold", () => {
    const hostileReport = {
      run: {
        pythonVersion: "/home/qa-user/.pyenv/versions/3.12/bin/python",
        packages: [{ runner: "vitest", runnerVersion: "sk-test123 /home/qa-user" }],
      },
      summary: {
        verdict: "error",
        caught: 1,
        scored: 2,
        error: { code: "WF-E306 sk-test123" },
        counts: { survived: "/home/qa-user" },
      },
      mutants: [{ lineText: { original: "const secret = 'sk-test123';" } }],
    };
    const text = renderIssue({
      platform: "linux",
      arch: "x64",
      node: "v22.18.0",
      configFile: "/home/qa-user/repo/wouldfail.config.json",
      lockfiles: [],
      lastReport: hostileReport,
    });
    expect(text).not.toContain("/home/qa-user");
    expect(text).not.toContain("sk-test123");
    expect(text).toContain("config: wouldfail.config.json");
    expect(text).toContain("python: none");
    expect(text).toContain("runner: vitest ?");
    expect(text).toContain("last code: none");
    expect(text).not.toMatch(/(^|\s)\/[A-Za-z]/m);
  });

  it("through a real repo with HOME and a secret in the env", () => {
    const r = repo({
      base: { "src/a.ts": "export const a = 1;\n", "pnpm-lock.yaml": "" },
      head: { "src/a.ts": "export const a = 2;\n" },
    });
    process.env["MY_API_KEY"] = "sk-test123";
    try {
      const out = doctor(r, true).stdout;
      expect(out).not.toContain(r.home);
      expect(out).not.toContain(r.dir);
      expect(out).not.toContain("sk-test123");
      expect(out).toContain("package manager: pnpm");
    } finally {
      delete process.env["MY_API_KEY"];
    }
  });
});

describe("report-path and schema", () => {
  it("N-W21: report-path prints <git-dir>/wouldfail/last-report.json, a linked worktree's own", () => {
    expect(renderReportPath("/r/.git")).toBe("/r/.git/wouldfail/last-report.json\n");
    expect(lastReportPath("/r/.git/worktrees/wt")).toBe(
      "/r/.git/worktrees/wt/wouldfail/last-report.json",
    );
  });

  it("schema report equals the shipped schema; unknown names are WF-E201", () => {
    expect(schemaText("report")).toBe(reportSchemaText());
    expect(schemaText("config")).toContain('"$schema"');
    expect(() => schemaText("agent-feedback")).toThrow(WouldfailError);
    expect(() => schemaText(undefined)).toThrow(/needs a name/);
    expect(() => schemaText("x")).toThrow(/unknown schema/);
  });
});
