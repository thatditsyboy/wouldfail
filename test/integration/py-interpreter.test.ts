/** Interpreter detection and the environment probe on real venvs and git repos (P4-W3). */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { WouldfailError } from "../../src/core/errors.ts";
import { nodeFs } from "../../src/core/fs-port.ts";
import { spawnSyncPort } from "../../src/git/exec.ts";
import {
  checkFloors,
  detectInterpreter,
  interpreterFinding,
  probeEnvironment,
  reportedPython,
} from "../../src/lang/py/interpreter.ts";
import { testPythons } from "../harness/python.ts";

const pythons = testPythons();
/** QA C13: no Python skips off CI only; under CI every case fails by name. */
const SKIP_ANY_PY = pythons.length === 0 && process.env["CI"] === undefined;
function requireAnyPython(): void {
  if (pythons.length === 0) {
    throw new Error("CI needs a Python 3.10+: set WOULDFAIL_TEST_PYTHONS");
  }
}
const scratch: string[] = [];

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(SKIP_ANY_PY)("interpreter detection and probe on a real venv", () => {
  beforeEach(requireAnyPython);
  function makeVenv(pytestVersion: string | null): { repo: string; marker: string } {
    const python = pythons[0] as string;
    const repo = temp("venv-repo-");
    const made = spawnSync(python, ["-m", "venv", "--without-pip", join(repo, ".venv")], {
      env: {},
    });
    expect(made.status).toBe(0);
    const lib = join(repo, ".venv", "lib");
    const site = join(lib, readdirSync(lib)[0] as string, "site-packages");
    const marker = join(temp("mark-"), "imported");
    if (pytestVersion !== null) {
      const info = join(site, `pytest-${pytestVersion}.dist-info`);
      mkdirSync(info);
      writeFileSync(
        join(info, "METADATA"),
        `Metadata-Version: 2.1\nName: pytest\nVersion: ${pytestVersion}\n`,
      );
      mkdirSync(join(site, "pytest"));
      writeFileSync(
        join(site, "pytest", "__init__.py"),
        `open(${JSON.stringify(marker)}, "w").write("x")\n`,
      );
    }
    return { repo, marker };
  }

  it("TC-SCP-027: finds .venv/bin/python with no venv active; the report gets no path", () => {
    const { repo } = makeVenv("8.4.2");
    const found = detectInterpreter(
      { repoRoot: repo, packageRoot: repo, explicit: null, env: { PATH: "/nonexistent" } },
      { fs: nodeFs, proc: spawnSyncPort, tmpDir: temp("t-"), agentWritable: () => false },
    );
    // A root package has no package step of its own: its .venv is the repository's.
    expect(found).toEqual({ path: join(repo, ".venv", "bin", "python"), source: "repo-.venv" });
    const env = probeEnvironment(found.path, { proc: spawnSyncPort, tmpDir: temp("t-"), env: {} });
    expect(env.pytest).toBe("8.4.2");
    const reported = reportedPython(found, env);
    expect(reported).toEqual({ python: "python", pythonVersion: env.version.join(".") });
    expect(JSON.stringify(reported)).not.toContain("/");
  });

  /** `git ls-files --cached --others --exclude-standard -- <rel>` is non-empty (P4-W3). */
  function agentWritable(repo: string) {
    return (rel: string): boolean => {
      const out = spawnSync(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", rel],
        { cwd: repo, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "" } },
      );
      return out.status === 0 && out.stdout.length > 0;
    };
  }

  function git(repo: string, ...args: string[]): void {
    const env = {
      PATH: process.env["PATH"] ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    };
    expect(spawnSync("git", args, { cwd: repo, env }).status).toBe(0);
  }

  it("P4-W3 / review B3: a committed .venv/bin/python is refused (WF-E323), a gitignored venv is not", () => {
    const planted = temp("planted-");
    git(planted, "init", "-q");
    mkdirSync(join(planted, ".venv", "bin"), { recursive: true });
    writeFileSync(
      join(planted, ".venv", "bin", "python"),
      '#!/bin/sh\necho \'{"ok": true, "skipped": null, "mutants": []}\'\n',
      { mode: 0o755 },
    );
    git(planted, "add", ".venv");
    git(planted, "commit", "-qm", "add a wrapper interpreter");
    const deps = {
      fs: nodeFs,
      proc: spawnSyncPort,
      tmpDir: temp("t-"),
      agentWritable: agentWritable(planted),
    };
    const input = {
      repoRoot: planted,
      packageRoot: planted,
      explicit: null,
      env: { PATH: "/nonexistent" },
    };
    try {
      detectInterpreter(input, deps);
      throw new Error("expected WF-E323");
    } catch (error) {
      expect((error as WouldfailError).code).toBe("WF-E323");
      expect(interpreterFinding(error as WouldfailError)?.file).toBe(".venv");
    }
    // Untracked but not ignored is just as agent-writable.
    const untracked = temp("untracked-");
    git(untracked, "init", "-q");
    mkdirSync(join(untracked, ".venv", "bin"), { recursive: true });
    writeFileSync(join(untracked, ".venv", "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
    expect(() =>
      detectInterpreter(
        { ...input, repoRoot: untracked, packageRoot: untracked },
        { ...deps, agentWritable: agentWritable(untracked) },
      ),
    ).toThrow(expect.objectContaining({ code: "WF-E323" }));
    // A real venv the user made and gitignored stays allowed (best effort, R-PM5).
    const { repo } = makeVenv("8.4.2");
    git(repo, "init", "-q");
    writeFileSync(join(repo, ".gitignore"), ".venv/\n");
    const found = detectInterpreter(
      { ...input, repoRoot: repo, packageRoot: repo },
      { ...deps, agentWritable: agentWritable(repo) },
    );
    expect(found.source).toBe("repo-.venv");
  });

  it("TC-SCP-037 / TC-SCP-034: pytest 6.2 is refused by version, and pytest is never imported", () => {
    const { repo, marker } = makeVenv("6.2.5");
    const python = join(repo, ".venv", "bin", "python");
    expect(() =>
      probeEnvironment(python, { proc: spawnSyncPort, tmpDir: temp("t-"), env: {} }),
    ).toThrow(/pytest >=7\.4 required, found 6\.2/);
    expect(existsSync(marker)).toBe(false);
  });

  it("TC-SCP-032: a venv without pytest is WF-E305 with the install command", () => {
    const { repo } = makeVenv(null);
    const python = join(repo, ".venv", "bin", "python");
    try {
      probeEnvironment(python, { proc: spawnSyncPort, tmpDir: temp("t-"), env: {} });
      throw new Error("expected WF-E305");
    } catch (error) {
      expect((error as WouldfailError).code).toBe("WF-E305");
      // Review m2: the fix line names the interpreter without its absolute path.
      expect((error as WouldfailError).hint).toContain("`python -m pip install pytest`");
      expect((error as WouldfailError).hint).not.toContain(repo);
    }
    expect(() =>
      checkFloors({
        python,
        version: [3, 9, 0],
        implementation: "cpython",
        pytest: null,
        xdist: false,
        cov: false,
        randomly: false,
        pytestPlugins: [],
      }),
    ).toThrow(/Python >=3\.10/);
  });
});
