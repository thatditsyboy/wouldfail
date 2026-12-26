/**
 * Shared fixture for the `wouldfail init` tests: a temp directory on the real filesystem and a
 * fake ProcPort that answers init's read-only git queries and records every other child (the
 * package manager), so no test touches the network.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CliIo } from "../../../src/cli/io.ts";
import { runCli } from "../../../src/cli/run-cli.ts";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import type { ProcOptions, ProcPort, ProcResult } from "../../../src/core/ports.ts";

export interface FakeGit {
  /** `rev-parse --show-toplevel`; undefined: the fixture root; null: not a repository. */
  readonly top?: string | null;
  readonly remote?: string | null;
  /** `symbolic-ref refs/remotes/origin/HEAD`, e.g. `refs/remotes/origin/trunk`. */
  readonly originHead?: string | null;
  /** Refs `rev-parse --verify` resolves. */
  readonly refs?: readonly string[];
  readonly current?: string | null;
}

export interface Call {
  readonly argv: readonly string[];
  readonly cwd: string;
}

export interface InitRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Fixture {
  readonly root: string;
  readonly calls: Call[];
  write(rel: string, text: string): void;
  read(rel: string): string | null;
  /** Every file under the root, repo-relative, sorted. */
  files(): string[];
  run(argv: readonly string[], options?: RunOptions): InitRun;
  cleanup(): void;
}

export interface RunOptions {
  readonly git?: FakeGit;
  readonly cwd?: string;
  readonly isTty?: boolean;
  /** Status the package manager child exits with (default 0). */
  readonly installStatus?: number;
  /** Called when the package manager runs, before init writes anything. */
  readonly onInstall?: () => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const ok = (stdout: string, status = 0): ProcResult => ({
  status,
  signal: null,
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
  spawnError: null,
  durationMs: 1,
});

/** git args without the leading `-c key=value` pairs. */
function gitArgs(args: readonly string[]): string[] {
  const out = [...args];
  while (out[0] === "-c") {
    out.splice(0, 2);
  }
  return out;
}

function answerGit(args: readonly string[], git: FakeGit, root: string): ProcResult {
  const key = gitArgs(args).join(" ");
  const fail = ok("", 1);
  if (key === "rev-parse --show-toplevel") {
    const top = git.top === undefined ? root : git.top;
    return top === null ? ok("", 128) : ok(`${top}\n`);
  }
  if (key === "remote get-url origin") {
    return git.remote == null ? ok("", 2) : ok(`${git.remote}\n`);
  }
  if (key === "symbolic-ref --quiet refs/remotes/origin/HEAD") {
    return git.originHead == null ? fail : ok(`${git.originHead}\n`);
  }
  if (key.startsWith("rev-parse --verify --quiet --end-of-options ")) {
    const ref = key.split(" ").at(-1) ?? "";
    return git.refs?.includes(ref) === true ? ok("0123abcd\n") : fail;
  }
  if (key === "symbolic-ref --quiet --short HEAD") {
    return git.current == null ? fail : ok(`${git.current}\n`);
  }
  return fail;
}

function fakeProc(root: string, calls: Call[], options: RunOptions): ProcPort {
  return {
    run(file: string, args: readonly string[], procOptions: ProcOptions): ProcResult {
      if (file === "git") {
        return answerGit(args, options.git ?? {}, root);
      }
      calls.push({ argv: [file, ...args], cwd: procOptions.cwd });
      options.onInstall?.();
      return ok("", options.installStatus ?? 0);
    },
  };
}

function listFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .sort();
}

export function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "wf-init-"));
  const calls: Call[] = [];
  return {
    root,
    calls,
    write(rel, text) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    },
    read(rel) {
      try {
        return readFileSync(join(root, rel), "utf8");
      } catch {
        return null;
      }
    },
    files: () => listFiles(root),
    run(argv, options = {}) {
      const out = { stdout: "", stderr: "" };
      const io: CliIo = {
        stdout: (text) => {
          out.stdout += text;
        },
        stderr: (text) => {
          out.stderr += text;
        },
        cwd: options.cwd ?? root,
        env: options.env ?? { PATH: process.env["PATH"] },
        fs: nodeTreeFs,
        proc: fakeProc(root, calls, options),
        interactive: options.isTty ?? false,
      };
      const code = runCli(argv, io);
      if (typeof code !== "number") {
        throw new Error("init is synchronous");
      }
      return { code, ...out };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ROOT = new URL("../../../", import.meta.url);

/** A file of this repository (templates/, integrations/), as text. */
export function repoFile(rel: string): string {
  return readFileSync(new URL(rel, ROOT), "utf8");
}
