import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../../src/core/errors.ts";
import type {
  FileStat,
  FsPort,
  ProcOptions,
  ProcPort,
  ProcResult,
} from "../../../../src/core/ports.ts";
import {
  detectInterpreter,
  displayPython,
  type InterpreterSource,
  interpreterFinding,
  reportedPython,
} from "../../../../src/lang/py/interpreter.ts";

/** In-memory FS: executables (mode 0o755), plain files, and symlinks to other entries. */
function fakeFs(entries: Readonly<Record<string, "exe" | "file" | { link: string }>>): FsPort {
  const stat = (path: string): FileStat | null => {
    const entry = entries[path];
    if (entry === undefined) {
      return null;
    }
    if (typeof entry === "object") {
      return { kind: "symlink", size: 0, mode: 0o777 };
    }
    return { kind: "file", size: 1, mode: entry === "exe" ? 0o755 : 0o644 };
  };
  return {
    readFile: () => null,
    lstat: stat,
    realpath: (path) => {
      let current = path;
      for (let i = 0; i < 10; i++) {
        const entry = entries[current];
        if (entry === undefined) {
          return null;
        }
        if (typeof entry !== "object") {
          return current;
        }
        current = entry.link;
      }
      return null;
    },
    writeFile: () => undefined,
    remove: () => undefined,
    mkdirp: () => undefined,
    rename: () => undefined,
  };
}

interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: ProcOptions;
}

function fakeProc(answer: (call: Call) => Partial<ProcResult>): ProcPort & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    run(file, args, options) {
      const call = { file, args, options };
      calls.push(call);
      return {
        status: 0,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        spawnError: null,
        durationMs: 1,
        ...answer(call),
      };
    },
  };
}

const BASE = "/usr/bin/python3.12";
const ALL: Record<string, "exe" | "file" | { link: string }> = {
  [BASE]: "exe",
  "/flag/python": "exe",
  "/venvs/active/bin/python": { link: BASE },
  "/repo/pkg/.venv/bin/python": { link: BASE },
  "/repo/.venv/bin/python": { link: BASE },
  "/repo/pkg/venv/bin/python": { link: BASE },
  "/repo/venv/bin/python": { link: BASE },
  "/repo/poetry.lock": "file",
  "/opt/poetry/bin/poetry": "exe",
  "/poetry/env/bin/python": { link: BASE },
  "/usr/local/bin/python3": "exe",
  "/usr/local/bin/python": "exe",
  "/usr/local/bin/uv": "exe",
};

const ENV = { VIRTUAL_ENV: "/venvs/active", PATH: "relative/bin:/opt/poetry/bin:/usr/local/bin" };

const NOTHING_WRITABLE = () => false;

function detect(
  entries: Record<string, "exe" | "file" | { link: string }>,
  explicit: { path: string; from: "flag" | "config" } | null = null,
  env: Record<string, string | undefined> = ENV,
  agentWritable: (rel: string) => boolean = NOTHING_WRITABLE,
) {
  const proc = fakeProc((call) =>
    call.file.endsWith("poetry") ? { stdout: Buffer.from("/poetry/env/bin/python\n") } : {},
  );
  const found = detectInterpreter(
    { repoRoot: "/repo", packageRoot: "/repo/pkg", explicit, env },
    { fs: fakeFs(entries), proc, tmpDir: "/tmp/run", agentWritable },
  );
  return { found, proc };
}

describe("interpreter detection (TC-SCP-026)", () => {
  it("walks the 8 steps in order, removing one candidate per row", () => {
    const entries = { ...ALL };
    const order: [InterpreterSource, string | null][] = [
      ["virtual-env", "/venvs/active/bin/python"],
      ["package-.venv", "/repo/pkg/.venv/bin/python"],
      ["repo-.venv", "/repo/.venv/bin/python"],
      ["package-venv", "/repo/pkg/venv/bin/python"],
      ["repo-venv", "/repo/venv/bin/python"],
      ["poetry", "/poetry/env/bin/python"],
      ["path-python3", "/usr/local/bin/python3"],
      ["path-python", "/usr/local/bin/python"],
    ];
    for (const [source, path] of order) {
      expect(detect(entries).found).toEqual({ source, path });
      if (source === "poetry") {
        delete entries["/repo/poetry.lock"];
      } else if (path !== null) {
        delete entries[path];
      }
    }
    expect(() => detect(entries)).toThrow(/no Python interpreter found/);
  });

  it("refuses a relative, empty or outside package root loudly (never looks there)", () => {
    const proc = fakeProc(() => ({}));
    const run = (repoRoot: string, packageRoot: string) =>
      detectInterpreter(
        { repoRoot, packageRoot, explicit: null, env: {} },
        { fs: fakeFs(ALL), proc, tmpDir: "/tmp/run", agentWritable: NOTHING_WRITABLE },
      );
    for (const [repo, pkg] of [
      ["/repo", "pkg"],
      ["/repo", ""],
      ["/repo", "/elsewhere"],
      ["/repo", "/repository"],
      ["repo", "repo/pkg"],
    ] as const) {
      expect(() => run(repo, pkg), `${repo} ${pkg}`).toThrow(
        expect.objectContaining({ code: "WF-E401" }),
      );
    }
    expect(proc.calls).toEqual([]);
  });

  it("nothing outside the repository is ever the package's .venv or venv", () => {
    // A fake file system with interpreters at the file-system root and beside the repository.
    const outside = {
      ...ALL,
      "/.venv/bin/python": "exe",
      "/venv/bin/python": "exe",
      "/repo-other/.venv/bin/python": "exe",
    } as const;
    const run = (packageRoot: string, entries: Record<string, "exe" | "file" | { link: string }>) =>
      detectInterpreter(
        { repoRoot: "/repo", packageRoot, explicit: null, env: { PATH: "/usr/local/bin" } },
        {
          fs: fakeFs(entries),
          proc: fakeProc(() => ({})),
          tmpDir: "/tmp/run",
          agentWritable: NOTHING_WRITABLE,
        },
      );
    // A root package: its .venv is the repository's, never `/.venv`.
    const rest = Object.fromEntries(
      Object.entries(outside).filter(([path]) => !path.startsWith("/venvs/")),
    );
    expect(run("/repo", rest)).toEqual({ path: "/repo/.venv/bin/python", source: "repo-.venv" });
    delete rest["/repo/.venv/bin/python"];
    delete rest["/repo/pkg/.venv/bin/python"];
    delete rest["/repo/pkg/venv/bin/python"];
    expect(run("/repo", rest)).toEqual({ path: "/repo/venv/bin/python", source: "repo-venv" });
    delete rest["/repo/venv/bin/python"];
    const last = run("/repo", rest);
    expect(last.path.startsWith("/.venv") || last.path.startsWith("/venv")).toBe(false);
    expect(last.source).not.toMatch(/^package-/);
    // A sub-package: its own .venv first, then the repository's (TC-SCP-026).
    expect(run("/repo/pkg", { ...ALL, ...outside })).toMatchObject({
      path: "/repo/pkg/.venv/bin/python",
      source: "package-.venv",
    });
  });

  it("an explicit --python or config path wins and must exist", () => {
    expect(detect(ALL, { path: "/flag/python", from: "flag" }).found).toEqual({
      path: "/flag/python",
      source: "flag",
    });
    expect(detect(ALL, { path: ".venv/bin/python", from: "config" }).found).toEqual({
      path: "/repo/.venv/bin/python",
      source: "config",
    });
    try {
      detect(ALL, { path: "/missing/python", from: "flag" });
      throw new Error("expected WF-E305");
    } catch (error) {
      expect((error as WouldfailError).code).toBe("WF-E305");
      expect((error as Error).message).toContain("--python");
    }
  });

  it("keeps the venv path (never resolved to the base interpreter) (TC-SCP-027)", () => {
    const { found } = detect({ "/repo/.venv/bin/python": { link: BASE }, [BASE]: "exe" }, null, {});
    expect(found.path).toBe("/repo/.venv/bin/python");
  });

  it("reports the interpreter by name and version only, never a path (OQ-06)", () => {
    const version = { version: [3, 12, 13] };
    expect(reportedPython({ path: "/repo/.venv/bin/python" }, version)).toEqual({
      python: "python",
      pythonVersion: "3.12.13",
    });
    expect(
      reportedPython({ path: "/home/qa-user/.pyenv/versions/3.12/bin/python3.12" }, version),
    ).toEqual({
      python: "python3.12",
      pythonVersion: "3.12.13",
    });
    expect(reportedPython({ path: "C:\\venv\\Scripts\\python.exe" }, version).python).toBe(
      "python.exe",
    );
    expect(reportedPython({ path: "/tmp/py\u001b[31mthon" }, version).python).toBe("python");
    expect(reportedPython({ path: "/" }, version).python).toBe("python");
  });

  it("never spawns uv and ignores relative PATH entries (TC-SCP-028)", () => {
    const entries = { "relative/bin/python3": "exe" as const, "/usr/local/bin/uv": "exe" as const };
    const { proc } = detect({ ...entries, "/usr/local/bin/python3": "exe" }, null, {
      PATH: "relative/bin:/usr/local/bin",
    });
    expect(proc.calls.map((c) => c.file)).toEqual([]);
    expect(
      detect({ ...entries, "/usr/local/bin/python3": "exe" }, null, {
        PATH: "relative/bin:/usr/local/bin",
      }).found.path,
    ).toBe("/usr/local/bin/python3");
  });

  it("asks poetry only with a lock file and poetry on PATH, with a 3 s cap", () => {
    const { proc } = detect({ ...ALL, "/venvs/active/bin/python": "file" }, null, {
      PATH: "/opt/poetry/bin:/usr/local/bin",
    });
    expect(proc.calls).toEqual([]);
    const lockOnly = {
      "/repo/poetry.lock": "file" as const,
      "/opt/poetry/bin/poetry": "exe" as const,
      [BASE]: "exe" as const,
      "/poetry/env/bin/python": { link: BASE },
    };
    const run = detect(lockOnly, null, { PATH: "/opt/poetry/bin" });
    expect(run.found.source).toBe("poetry");
    expect(run.proc.calls[0]?.args).toEqual([
      "env",
      "info",
      "--executable",
      "--directory",
      "/repo",
    ]);
    expect(run.proc.calls[0]?.options.timeoutMs).toBe(3000);
    expect(run.proc.calls[0]?.options.cwd).toBe("/tmp/run");
  });

  it("ignores a poetry answer that is not an executable absolute path", () => {
    const entries = {
      "/repo/poetry.lock": "file" as const,
      "/opt/poetry/bin/poetry": "exe" as const,
    };
    const proc = fakeProc(() => ({ stdout: Buffer.from("relative/python\n") }));
    expect(() =>
      detectInterpreter(
        {
          repoRoot: "/repo",
          packageRoot: "/repo",
          explicit: null,
          env: { PATH: "/opt/poetry/bin" },
        },
        { fs: fakeFs(entries), proc, tmpDir: "/tmp", agentWritable: NOTHING_WRITABLE },
      ),
    ).toThrow(/no Python interpreter/);
  });

  it("uses Scripts\\python.exe on win32", () => {
    const entries = { "/repo/.venv\\Scripts\\python.exe": "exe" as const };
    const found = detectInterpreter(
      { repoRoot: "/repo", packageRoot: "/repo", explicit: null, env: {}, platform: "win32" },
      {
        fs: fakeFs(entries),
        proc: fakeProc(() => ({})),
        tmpDir: "/tmp",
        agentWritable: NOTHING_WRITABLE,
      },
    );
    expect(found.path).toBe("/repo/.venv\\Scripts\\python.exe");
  });
});

describe("no interpreter from the change (P4-W3, P2-W6)", () => {
  const venv = { "/repo/.venv/bin/python": { link: BASE }, [BASE]: "exe" as const };

  function refusal(fn: () => unknown): WouldfailError {
    try {
      fn();
    } catch (error) {
      return error as WouldfailError;
    }
    throw new Error("expected a refusal");
  }

  it("refuses a tracked or untracked-not-ignored in-repo venv with WF-E323 and a T08 error", () => {
    const asked: string[] = [];
    const error = refusal(() =>
      detect(venv, null, {}, (rel) => {
        asked.push(rel);
        return rel === ".venv";
      }),
    );
    expect(error.code).toBe("WF-E323");
    expect(error.errorClass).toBe("repo");
    expect(error.exitCode).toBe(3);
    expect(error.message).toContain(".venv/bin/python");
    expect(error.message).not.toContain("/repo/");
    expect(asked[0]).toBe(".venv");
    expect(interpreterFinding(error)).toEqual({
      rule: "T08",
      severity: "error",
      file: ".venv",
      path: ".venv",
      line: 0,
      span: "file",
      message:
        "this change supplies its own Python interpreter (.venv/bin/python); wouldfail did not run it",
    });
  });

  it("allows a gitignored venv and never refuses --python or config", () => {
    expect(detect(venv, null, {}).found.source).toBe("repo-.venv");
    const writable = () => true;
    expect(
      detect(venv, { path: ".venv/bin/python", from: "flag" }, {}, writable).found.source,
    ).toBe("flag");
    expect(
      detect(venv, { path: ".venv/bin/python", from: "config" }, {}, writable).found.source,
    ).toBe("config");
  });

  it("refuses an activated in-repo venv, a PATH interpreter in the repo, and a symlink into tracked files", () => {
    const active = { "/repo/envs/x/bin/python": { link: BASE }, [BASE]: "exe" as const };
    expect(
      refusal(() =>
        detect(active, null, { VIRTUAL_ENV: "/repo/envs/x" }, (rel) => rel === "envs/x"),
      ).code,
    ).toBe("WF-E323");
    const onPath = { "/repo/bin/python3": "exe" as const };
    expect(
      refusal(() => detect(onPath, null, { PATH: "/repo/bin" }, (rel) => rel === "bin/python3"))
        .code,
    ).toBe("WF-E323");
    const symlinked = {
      "/repo/.venv/bin/python": { link: "/repo/tools/py" },
      "/repo/tools/py": "exe" as const,
    };
    expect(refusal(() => detect(symlinked, null, {}, (rel) => rel === "tools/py")).code).toBe(
      "WF-E323",
    );
    // Outside the repository nothing is asked.
    const asked: string[] = [];
    detect({ "/usr/local/bin/python3": "exe" }, null, { PATH: "/usr/local/bin" }, (rel) => {
      asked.push(rel);
      return true;
    });
    expect(asked).toEqual([]);
  });

  it("interpreterFinding ignores other errors", () => {
    expect(interpreterFinding(new WouldfailError("WF-E305", "x"))).toBeNull();
    expect(interpreterFinding(new WouldfailError("WF-E323", "x"))).toBeNull();
  });

  it("names interpreters without absolute paths (review m2)", () => {
    const where = { repoRoot: "/home/u/repo", home: "/home/u" };
    expect(displayPython("/home/u/repo/.venv/bin/python", where)).toBe(".venv/bin/python");
    expect(displayPython("/home/u/.pyenv/versions/3.12.1/bin/python", where)).toBe(
      "~/.pyenv/versions/3.12.1/bin/python",
    );
    expect(displayPython("/usr/bin/python3", where)).toBe("python3");
    expect(displayPython("/usr/bin/python3", { repoRoot: "/r", home: null })).toBe("python3");
  });
});
