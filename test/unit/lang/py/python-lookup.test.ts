// Which Python wouldfail may run (PS-18 to PS-20):
// - darwin, every context: Apple's /usr/bin/python3 launcher (or anything resolving to it) is never
//   run; the developer tools' Pythons that exist stand for it, found without running anything.
// - Action precheck: every trusted directory in turn, so an old /usr/bin/python3 does not hide a
//   newer one later; a link into HOME, RUNNER_TEMP or the workspace is refused; PATH is never used.
// - Action analyze: trusted first, then PATH minus the workspace, RUNNER_TEMP and HOME, except the
//   runner's tool cache.
// - CLI and hook: PATH order as before.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { factsPythons, flagPythonCandidate } from "../../../../src/core/check.ts";
import { nodeFs } from "../../../../src/core/fs-port.ts";
import type { FileStat, FsPort, ProcPort, ProcResult } from "../../../../src/core/ports.ts";
import {
  APPLE_LAUNCHER,
  APPLE_PYTHONS,
  type BinaryProbe,
  trustedPythons,
} from "../../../../src/core/trusted-bin.ts";
import { firstFactsPort, pathPythons } from "../../../../src/lang/py/facts-port.ts";
import { detectInterpreter } from "../../../../src/lang/py/interpreter.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

const CLT = APPLE_PYTHONS[0] as string;
const CLT_REAL = "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/python3";
const EXE: FileStat = { kind: "file", size: 1, mode: 0o755 };

/** A filesystem of executables: path → real path. */
function fakeFs(links: Readonly<Record<string, string>>): FsPort {
  const reals = new Set(Object.values(links));
  const unused = () => {
    throw new Error("read-only");
  };
  return {
    readFile: () => null,
    lstat: (p) => (reals.has(p) ? EXE : null),
    realpath: (p) => links[p] ?? (reals.has(p) ? p : null),
    writeFile: unused,
    remove: unused,
    mkdirp: unused,
    rename: unused,
  };
}
const probeOf = (fs: FsPort): BinaryProbe => ({
  realExecutable: (p) => {
    const real = fs.realpath(p);
    return real !== null && fs.lstat(real)?.kind === "file" ? real : null;
  },
});

/** Records every spawn; answers the version probe with `versions[path]`. */
function recordingProc(versions: Readonly<Record<string, string>>, spawned: string[]): ProcPort {
  return {
    run(file): ProcResult {
      spawned.push(file);
      const version = versions[file];
      return {
        status: version === undefined ? 1 : 0,
        signal: null,
        stdout: Buffer.from(version === undefined ? "" : `${version}\ncpython\n`),
        stderr: Buffer.alloc(0),
        spawnError: null,
        durationMs: 1,
      };
    },
  };
}

describe("Apple's launcher is never run on darwin", () => {
  const fs = fakeFs({
    [APPLE_LAUNCHER]: APPLE_LAUNCHER,
    "/usr/local/bin/python3": APPLE_LAUNCHER,
    [CLT]: CLT_REAL,
    "/opt/homebrew/bin/python3": "/opt/homebrew/Cellar/python/3.12/bin/python3",
  });

  it("PATH (CLI and hook): the launcher, or a link to it, stands for the developer tools' Python", () => {
    const env = { PATH: "/usr/bin:/usr/local/bin:/opt/homebrew/bin" };
    const darwin = pathPythons(fs, env, "/repo", { platform: "darwin" });
    expect(darwin).not.toContain(APPLE_LAUNCHER);
    expect(darwin).toEqual([CLT_REAL, "/opt/homebrew/Cellar/python/3.12/bin/python3"]);
    // Elsewhere the order is unchanged.
    expect(pathPythons(fs, env, "/repo", { platform: "linux" })).toEqual([
      APPLE_LAUNCHER,
      "/opt/homebrew/Cellar/python/3.12/bin/python3",
    ]);
  });

  it("with no developer tools the launcher is dropped, and the newer Python later on PATH is used", () => {
    const bare = fakeFs({
      [APPLE_LAUNCHER]: APPLE_LAUNCHER,
      "/opt/homebrew/bin/python3": "/opt/homebrew/py312",
    });
    const spawned: string[] = [];
    const candidates = pathPythons(bare, { PATH: "/usr/bin:/opt/homebrew/bin" }, "/repo", {
      platform: "darwin",
    });
    const port = firstFactsPort(candidates, {
      fs: nodeFs,
      proc: recordingProc({ "/opt/homebrew/py312": "3 12 1" }, spawned),
      cwd: tmpdir(),
    });
    expect(port).not.toBeNull();
    expect(spawned).toEqual(["/opt/homebrew/py312"]);
  });

  it("with none at all nothing is run, and no port means WF-E326 later", () => {
    const only = fakeFs({ [APPLE_LAUNCHER]: APPLE_LAUNCHER });
    const spawned: string[] = [];
    const candidates = pathPythons(only, { PATH: "/usr/bin" }, "/repo", { platform: "darwin" });
    expect(candidates).toEqual([]);
    expect(
      firstFactsPort(candidates, { fs: nodeFs, proc: recordingProc({}, spawned), cwd: "/" }),
    ).toBeNull();
    expect(spawned).toEqual([]);
  });

  it("trusted directories (Action): the launcher is replaced the same way", () => {
    expect(trustedPythons({}, probeOf(fs), "darwin")).toEqual([
      CLT_REAL,
      "/opt/homebrew/Cellar/python/3.12/bin/python3",
    ]);
  });

  it("the pytest interpreter: the launcher on PATH resolves to the developer tools' Python", () => {
    const input = {
      repoRoot: "/repo",
      packageRoot: "/repo",
      explicit: null,
      env: { PATH: "/usr/bin" },
      platform: "darwin",
    };
    const deps = {
      fs,
      proc: recordingProc({}, []),
      tmpDir: "/tmp",
      agentWritable: () => false,
    };
    expect(detectInterpreter(input, deps).path).toBe(CLT_REAL);
    const bare = { ...deps, fs: fakeFs({ [APPLE_LAUNCHER]: APPLE_LAUNCHER }) };
    expect(() => detectInterpreter(input, bare)).toThrow(/WF-E305|no Python interpreter/);
  });

  it("PS-22: --python, config or a venv that resolves to the launcher is refused, never run", () => {
    const deps = {
      fs: fakeFs({ [APPLE_LAUNCHER]: APPLE_LAUNCHER, "/repo/.venv/bin/python": APPLE_LAUNCHER }),
      proc: recordingProc({}, []),
      tmpDir: "/tmp",
      agentWritable: () => false,
    };
    const base = { repoRoot: "/repo", packageRoot: "/repo", env: { PATH: "" }, platform: "darwin" };
    for (const explicit of [
      { path: APPLE_LAUNCHER, from: "flag" as const },
      { path: APPLE_LAUNCHER, from: "config" as const },
      null,
    ]) {
      expect(
        () => detectInterpreter({ ...base, explicit }, deps),
        JSON.stringify(explicit),
      ).toThrow(/Apple's \/usr\/bin\/python3 launcher/);
    }
    // SEC-44: the message never shows an absolute path or the user name (VIRTUAL_ENV outside
    // the repo and HOME, and under HOME).
    for (const venv of ["/opt/envs/alice-proj", "/Users/alice/venvs/proj"]) {
      const viaEnv = {
        fs: fakeFs({ [APPLE_LAUNCHER]: APPLE_LAUNCHER, [`${venv}/bin/python`]: APPLE_LAUNCHER }),
        proc: recordingProc({}, []),
        tmpDir: "/tmp",
        agentWritable: () => false,
      };
      const input = {
        ...base,
        explicit: null,
        env: { PATH: "", VIRTUAL_ENV: venv, HOME: "/Users/alice" },
      };
      let message = "";
      try {
        detectInterpreter(input, viaEnv);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/launcher/);
      expect(message, message).not.toContain("alice");
      expect(message, message).not.toContain(venv);
    }
    // Elsewhere the same venv is used as found.
    expect(detectInterpreter({ ...base, explicit: null, platform: "linux" }, deps).path).toBe(
      "/repo/.venv/bin/python",
    );
  });
});

describe("Action precheck: every trusted directory, never PATH (PS-18)", () => {
  it("a too-old /usr/bin/python3 does not hide a 3.12 in a later trusted directory", () => {
    const fs = fakeFs({
      "/usr/bin/python3": "/usr/bin/python3",
      "/opt/homebrew/bin/python3": "/opt/homebrew/py312",
    });
    const list = trustedPythons({}, probeOf(fs), "linux");
    expect(list).toEqual(["/usr/bin/python3", "/opt/homebrew/py312"]);
    const spawned: string[] = [];
    const port = firstFactsPort(list, {
      fs: nodeFs,
      proc: recordingProc(
        { "/usr/bin/python3": "3 9 6", "/opt/homebrew/py312": "3 12 1" },
        spawned,
      ),
      cwd: tmpdir(),
    });
    expect(port).not.toBeNull();
    expect(spawned).toEqual(["/usr/bin/python3", "/opt/homebrew/py312"]);
  });

  it("a trusted-directory link into HOME, RUNNER_TEMP or the workspace is refused, and the lookup goes on", () => {
    const fs = fakeFs({
      "/usr/bin/python3": "/home/runner/evil/python3",
      "/bin/python3": "/runner/temp/python3",
      "/usr/local/bin/python3": "/work/repo/.venv/bin/python3",
      "/opt/homebrew/bin/python3": "/opt/homebrew/py312",
    });
    const env = { HOME: "/home/runner", RUNNER_TEMP: "/runner/temp", GITHUB_WORKSPACE: "/work" };
    expect(trustedPythons(env, probeOf(fs), "linux")).toEqual(["/opt/homebrew/py312"]);
  });
});

describe("Action analyze: PATH without the workspace, RUNNER_TEMP and HOME (PS-19)", () => {
  function stub(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "python3");
    writeFileSync(path, "#!/bin/sh\nexit 1\n");
    chmodSync(path, 0o755);
    return path;
  }

  /** Stubs in the workspace (outside the repo), RUNNER_TEMP, HOME and a tool cache inside HOME. */
  function layout(cacheOf: (root: string, home: string) => string) {
    const root = mkdtempSync(join(tmpdir(), "wf-pylookup-"));
    dirs.push(root);
    const home = join(root, "home");
    const work = join(root, "work");
    const repo = join(work, "repo");
    mkdirSync(repo, { recursive: true });
    const entries = {
      workspace: stub(join(work, "tools", "bin")),
      temp: stub(join(root, "temp", "bin")),
      home: stub(join(home, ".local", "bin")),
      cache: stub(join(home, "hostedtoolcache", "Python", "3.12", "bin")),
    };
    symlinkSync(entries.home, join(root, "temp", "bin", "python3.12"));
    const env = {
      PATH: Object.values(entries)
        .map((p) => join(p, ".."))
        .join(":"),
      HOME: home,
      RUNNER_TEMP: join(root, "temp"),
      GITHUB_WORKSPACE: work,
      RUNNER_TOOL_CACHE: cacheOf(root, home),
    };
    const real = (p: string) => nodeFs.realpath(p) ?? p;
    const found = (context: "action" | "cli") =>
      factsPythons(context, nodeFs as never, env, repo).filter((p) => p.startsWith(real(root)));
    return { entries, env, real, found, root, home };
  }

  it("only the tool cache survives among user-writable PATH entries", () => {
    const { entries, real, found } = layout((_, home) => join(home, "hostedtoolcache"));
    expect(found("action")).toEqual([real(entries.cache)]);
    // The CLI and hook keep every PATH entry outside the repository, in order.
    expect(found("cli")).toEqual([
      real(entries.workspace),
      real(entries.temp),
      real(entries.home),
      real(entries.cache),
    ]);
  });

  it("PS-22: a tool cache of / is ignored, so nothing user-writable survives", () => {
    const { found } = layout(() => "/");
    expect(found("action")).toEqual([]);
  });

  it("PS-22: a tool cache above the workspace lifts only the HOME refusal", () => {
    const { entries, real, found } = layout((root) => root);
    expect(found("action")).toEqual([real(entries.home), real(entries.cache)]);
  });

  it("PS-22: a HOME given through a symlink is refused by its real path too", () => {
    const { entries, env, real, root } = layout((_, home) => join(home, "hostedtoolcache"));
    const linked = join(root, "home-link");
    symlinkSync(env.HOME, linked);
    const viaLink = { ...env, HOME: linked, RUNNER_TOOL_CACHE: "" };
    const found = factsPythons(
      "action",
      nodeFs as never,
      viaLink,
      join(env.GITHUB_WORKSPACE, "repo"),
    );
    expect(found.filter((p) => p.startsWith(real(root)))).toEqual([]);
    // The trusted lookup too: a trusted python3 that resolves into the linked HOME is refused.
    const probe: BinaryProbe = {
      realExecutable: (p) => (p === "/usr/local/bin/python3" ? real(entries.home) : null),
      realDir: (p) => nodeFs.realpath(p),
    };
    expect(trustedPythons({ HOME: linked }, probe, "linux")).toEqual([]);
    expect(trustedPythons({}, probe, "linux")).toEqual([real(entries.home)]);
  });
});

describe("PS-24: the CLI's --python as the tamper helper's last candidate", () => {
  const fs = fakeFs({
    "/opt/py312/bin/python3.12": "/opt/py312/bin/python3.12",
    "/repo/.venv/bin/python": "/opt/py312/bin/python3.12",
    "/repo/tools/python3": "/repo/tools/python3",
    "/usr/bin/python3": APPLE_LAUNCHER,
    "/usr/local/bin/python3": "/usr/local/py39",
  });

  it("is used, by its resolved path, only in the CLI; never in the hook or the Action", () => {
    expect(flagPythonCandidate("/opt/py312/bin/python3.12", "cli", fs, "/repo")).toEqual({
      path: "/opt/py312/bin/python3.12",
      note: "the given --python is older than 3.10 or does not run",
    });
    // A .venv link inside the repo that resolves outside it runs as its real path.
    expect(flagPythonCandidate(".venv/bin/python", "cli", fs, "/repo").path).toBe(
      "/opt/py312/bin/python3.12",
    );
    for (const context of ["hook", "action"] as const) {
      expect(flagPythonCandidate("/opt/py312/bin/python3.12", context, fs, "/repo")).toEqual({
        path: null,
        note: null,
      });
    }
    expect(flagPythonCandidate(null, "cli", fs, "/repo")).toEqual({ path: null, note: null });
  });

  it("is refused inside the repository and as Apple's launcher, with a reason and no path", () => {
    const inside = flagPythonCandidate("tools/python3", "cli", fs, "/repo");
    expect(inside.path).toBeNull();
    expect(inside.note).toBe(
      "the given --python lies inside the repository, so the change could have written it",
    );
    const launcher = flagPythonCandidate("/usr/bin/python3", "cli", fs, "/repo", "darwin");
    expect(launcher.path).toBeNull();
    expect(launcher.note).toMatch(/Apple's launcher/);
    expect(flagPythonCandidate("/nope/python3", "cli", fs, "/repo").note).toMatch(/not found/);
  });

  it("comes after every PATH candidate, and one older than 3.10 never becomes the helper", () => {
    const spawned: string[] = [];
    const proc = recordingProc(
      { "/usr/local/py39": "3 9 6", "/opt/py312/bin/python3.12": "3 12 1" },
      spawned,
    );
    const pathFirst = pathPythons(fs, { PATH: "/usr/local/bin" }, "/repo", { platform: "linux" });
    const flag = flagPythonCandidate("/opt/py312/bin/python3.12", "cli", fs, "/repo").path;
    const port = firstFactsPort([...pathFirst, flag as string], {
      fs: nodeFs,
      proc,
      cwd: tmpdir(),
    });
    expect(port).not.toBeNull();
    expect(spawned).toEqual(["/usr/local/py39", "/opt/py312/bin/python3.12"]);
    // A flag Python older than 3.10 is probed and refused like any other candidate.
    const old = recordingProc({ "/opt/py312/bin/python3.12": "3 9 18" }, []);
    expect(firstFactsPort([flag as string], { fs: nodeFs, proc: old, cwd: tmpdir() })).toBeNull();
  });
});

describe("PS-25: containment by the file system's own spelling (case and Unicode form)", () => {
  function tree(repoName: string) {
    const top = mkdtempSync(join(tmpdir(), "wf-case-"));
    dirs.push(top);
    const repo = join(top, repoName);
    const tools = join(repo, "tools");
    mkdirSync(tools, { recursive: true });
    const python = join(tools, "python3");
    writeFileSync(python, "#!/bin/sh\nexit 1\n");
    chmodSync(python, 0o755);
    return { top, repo, python };
  }
  // Probed on this disk: names that differ only in case or Unicode form are one folder or two.
  const probe = tree("repo");
  const caseInsensitive = existsSync(join(probe.top, "REPO"));
  const nfc = tree("caf\u00e9");
  const formInsensitive = existsSync(join(nfc.top, "cafe\u0301"));

  // No skip: each disk gets the outcome its own answer implies, so both cases run everywhere.
  it("REPO/tools/python3: inside repo where the disk ignores case, its own folder where it does not", () => {
    const { top, repo } = tree("repo");
    const upper = join(top, "REPO", "tools", "python3");
    if (!caseInsensitive) {
      // Case-sensitive disk (the Linux run): REPO is a different folder, outside repo.
      mkdirSync(join(top, "REPO", "tools"), { recursive: true });
      writeFileSync(upper, "#!/bin/sh\nexit 1\n");
      chmodSync(upper, 0o755);
      expect(flagPythonCandidate(upper, "cli", nodeFs, repo).path).toBe(nodeFs.realpath(upper));
      return;
    }
    expect(flagPythonCandidate(upper, "cli", nodeFs, repo).path).toBeNull();
    // A link in the repository to that spelling, and a PATH entry spelled that way.
    symlinkSync(upper, join(repo, "py-link"));
    expect(flagPythonCandidate("py-link", "cli", nodeFs, repo).path).toBeNull();
    expect(pathPythons(nodeFs, { PATH: join(top, "REPO", "tools") }, repo)).toEqual([]);
    // The Action's PATH rule (workspace refused) and the trusted lookup (HOME refused) too.
    const env = { PATH: join(top, "REPO", "tools"), GITHUB_WORKSPACE: repo };
    expect(factsPythons("action", nodeFs as never, env, join(top, "elsewhere"))).not.toContain(
      nodeFs.realpath(join(repo, "tools", "python3")),
    );
    const probeFs: BinaryProbe = {
      realExecutable: (p) => (p === "/usr/local/bin/python3" ? nodeFs.realpath(upper) : null),
      realDir: (p) => nodeFs.realpath(p),
    };
    expect(trustedPythons({ HOME: join(top, "REPO") }, probeFs, "linux")).toEqual([]);
  });

  it("café in its other Unicode form: one folder where the disk folds forms, another where not", () => {
    const { top, repo } = tree("caf\u00e9");
    const nfdDir = join(top, "cafe\u0301", "tools");
    const nfd = join(nfdDir, "python3");
    if (!formInsensitive) {
      mkdirSync(nfdDir, { recursive: true });
      writeFileSync(nfd, "#!/bin/sh\nexit 1\n");
      chmodSync(nfd, 0o755);
      expect(flagPythonCandidate(nfd, "cli", nodeFs, repo).path).toBe(nodeFs.realpath(nfd));
      return;
    }
    expect(flagPythonCandidate(nfd, "cli", nodeFs, repo).path).toBeNull();
    expect(pathPythons(nodeFs, { PATH: nfdDir }, repo)).toEqual([]);
  });
});
