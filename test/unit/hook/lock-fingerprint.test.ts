/**
 * The hook lock (premortem M13, N-PM-27): forged, foreign, dead or stale locks are broken; a
 * live check of another fingerprint makes the caller allow with a notice after 10 s; the same
 * fingerprint waits and reuses. The fingerprint and the docs-only rule (premortem M12, N-PM-26):
 * raw bytes, symlinks by target, unreadable files by marker, never an exception. The state
 * directory is a real 0700 directory or nothing (TC-SEC-063).
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearPathFlags,
  hookFingerprint,
  isDocsOnly,
  nodeFingerprintFs,
  pathMarker,
} from "../../../src/core/hook-scope.ts";
import type { ProcPort } from "../../../src/core/ports.ts";
import {
  acquireLock,
  CONTENTION_WAIT_MS,
  honoured,
  type LockDeps,
} from "../../../src/hook/lock.ts";
import {
  clearOwnFlags,
  LOCK_FILE,
  retryUnflagged,
  stateDir,
  writeAtomic,
} from "../../../src/hook/store.ts";

const FP1 = "1".repeat(64);
const FP2 = "2".repeat(64);
let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
  dirs = [];
});
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "wf-hook-unit-"));
  dirs.push(d);
  return d;
}

function fakeDeps(overrides: Partial<LockDeps> = {}): LockDeps & { clock: { t: number } } {
  const clock = { t: 1_000_000 };
  return {
    clock,
    now: () => clock.t,
    pid: 100,
    isAlive: () => true,
    commandOf: () => "node /x/node_modules/.bin/wouldfail hook claude",
    sleep: async (ms) => {
      clock.t += ms;
    },
    maxAgeMs: 180_000,
    ...overrides,
  };
}

const lockRecord = (pid: number, fingerprint: string, startedAt: number) =>
  JSON.stringify({ tool: "wouldfail", pid, fingerprint, startedAt });

describe("hook.lock (M13)", () => {
  it("takes a free lock and releases it", async () => {
    const dir = temp();
    const result = await acquireLock(dir, FP1, fakeDeps(), 1000);
    expect(result.kind).toBe("acquired");
    expect(lstatSync(join(dir, LOCK_FILE)).mode & 0o777).toBe(0o600);
    if (result.kind === "acquired") {
      result.release();
    }
    expect(() => lstatSync(join(dir, LOCK_FILE))).toThrow();
  });

  it.each([
    ["garbage", "not json", {}],
    ["a dead PID", lockRecord(7, FP2, 1_000_000), { isAlive: () => false }],
    [
      "a PID that is not wouldfail (the agent's shell)",
      lockRecord(7, FP2, 1_000_000),
      { commandOf: () => "-zsh" },
    ],
    ["an unreadable command line", lockRecord(7, FP2, 1_000_000), { commandOf: () => null }],
    ["a lock older than budget + 60 s", lockRecord(7, FP2, 1_000_000 - 200_000), {}],
  ])("breaks a lock held by %s and proceeds", async (_name, content, overrides) => {
    const dir = temp();
    writeFileSync(join(dir, LOCK_FILE), content);
    const result = await acquireLock(dir, FP1, fakeDeps(overrides), 1000);
    expect(result.kind).toBe("acquired");
  });

  it("a live check of another fingerprint: waits 10 s, then busy (the caller allows with a notice)", async () => {
    const dir = temp();
    writeFileSync(join(dir, LOCK_FILE), lockRecord(7, FP2, 1_000_000));
    const deps = fakeDeps();
    const result = await acquireLock(dir, FP1, deps, 60_000);
    expect(result.kind).toBe("busy");
    expect(deps.clock.t - 1_000_000).toBeGreaterThanOrEqual(CONTENTION_WAIT_MS);
    expect(deps.clock.t - 1_000_000).toBeLessThan(CONTENTION_WAIT_MS + 1000);
  });

  it("the same fingerprint: waits for the holder, then reuses its result", async () => {
    const dir = temp();
    const path = join(dir, LOCK_FILE);
    writeFileSync(path, lockRecord(7, FP1, 1_000_000));
    const deps = fakeDeps({
      sleep: async (ms) => {
        deps.clock.t += ms;
        if (deps.clock.t > 1_000_500) {
          rmSync(path, { force: true });
        }
      },
    });
    expect((await acquireLock(dir, FP1, deps, 60_000)).kind).toBe("same-finished");
  });

  it("this process's own PID is never honoured", () => {
    expect(
      honoured({ tool: "wouldfail", pid: 100, fingerprint: FP1, startedAt: 1_000_000 }, fakeDeps()),
    ).toBe(false);
  });
});

describe("state directory (R13, TC-SEC-063)", () => {
  it("is created 0700 and written 0600; a symlinked directory is refused", () => {
    const gitDir = temp();
    const dir = stateDir(gitDir);
    expect(dir).toBe(join(gitDir, "wouldfail"));
    expect(lstatSync(join(gitDir, "wouldfail")).mode & 0o777).toBe(0o700);
    expect(writeAtomic(join(gitDir, "wouldfail"), "x.json", "{}")).toBe(true);
    expect(lstatSync(join(gitDir, "wouldfail", "x.json")).mode & 0o777).toBe(0o600);
    const other = temp();
    const evil = temp();
    symlinkSync(evil, join(other, "wouldfail"));
    expect(stateDir(other)).toBeNull();
  });

  it("a folder of ours with its owner bits taken away (0500) is put back to 0700", () => {
    const gitDir = temp();
    const dir = join(gitDir, "wouldfail");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o500);
    expect(stateDir(gitDir)).toBe(dir);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
  });

  for (const mode of [0o300, 0o100, 0o000]) {
    it(`a folder of ours at ${mode.toString(8).padStart(3, "0")}, without the read bit, is put back to 0700 (PS-31)`, () => {
      const gitDir = temp();
      const dir = join(gitDir, "wouldfail");
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, mode);
      try {
        expect(stateDir(gitDir)).toBe(dir);
        expect(lstatSync(dir).mode & 0o777).toBe(0o700);
        expect(writeAtomic(dir, "hook-state.json", "{}")).toBe(true);
      } finally {
        chmodSync(dir, 0o700);
      }
    });
  }

  it.runIf(process.platform === "darwin")(
    "macOS: a folder of ours at 000 with uchg is put back to 0700 and written",
    () => {
      const gitDir = temp();
      const dir = join(gitDir, "wouldfail");
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o000);
      execFileSync("chflags", ["uchg", dir]);
      try {
        expect(stateDir(gitDir)).toBe(dir);
        expect(lstatSync(dir).mode & 0o777).toBe(0o700);
        expect(writeAtomic(dir, "hook-state.json", "{}")).toBe(true);
      } finally {
        execFileSync("chflags", ["-h", "0", dir]);
        chmodSync(dir, 0o700);
      }
    },
  );

  it("a folder owned by another user is never repaired, only read as it is", () => {
    const gitDir = temp();
    const dir = join(gitDir, "wouldfail");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o500);
    const someoneElse = (process.getuid?.() ?? 0) + 1;
    expect(stateDir(gitDir, someoneElse)).toBe(dir);
    expect(lstatSync(dir).mode & 0o777).toBe(0o500);
    chmodSync(dir, 0o700);
  });

  it("clears our own user flags only on macOS/BSD, only on a real path we own", () => {
    const gitDir = temp();
    const file = join(gitDir, "f");
    writeFileSync(file, "x");
    const link = join(gitDir, "l");
    symlinkSync(file, link);
    expect(clearOwnFlags(file, undefined, "linux")).toBe(false);
    expect(clearOwnFlags(link, undefined, "darwin")).toBe(false);
    expect(clearOwnFlags(file, (process.getuid?.() ?? 0) + 1, "darwin")).toBe(false);
    expect(clearOwnFlags(join(gitDir, "missing"), undefined, "darwin")).toBe(false);
  });

  it("clears flags with the fixed chflags binary, on the path itself, only on flag platforms", () => {
    const calls: string[][] = [];
    const proc = {
      run: (file: string, args: readonly string[]) => {
        calls.push([file, ...args]);
        return { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    } as unknown as ProcPort;
    expect(clearPathFlags("/x/wouldfail", "linux", proc)).toBe(false);
    expect(calls).toEqual([]);
    expect(clearPathFlags("/x/wouldfail", "darwin", proc)).toBe(true);
    expect(calls).toEqual([["/usr/bin/chflags", "-h", "0", "/x/wouldfail"]]);
  });

  it("retries a write refused with EPERM only once, and never another error", () => {
    const gitDir = temp();
    let calls = 0;
    expect(() =>
      retryUnflagged(gitDir, () => {
        calls++;
        throw Object.assign(new Error("no"), { code: "EACCES" });
      }),
    ).toThrow("no");
    expect(calls).toBe(1);
  });

  it.runIf(process.platform === "darwin")(
    "macOS: a uchg folder of ours takes the lock and the state again",
    () => {
      const gitDir = temp();
      const dir = stateDir(gitDir) as string;
      execFileSync("chflags", ["uchg", dir]);
      try {
        expect(writeAtomic(dir, "hook-state.json", "{}")).toBe(true);
        writeFileSync(join(dir, "probe"), "x");
      } finally {
        execFileSync("chflags", ["nouchg", dir]);
      }
      execFileSync("chflags", ["uchg", join(dir, "hook-state.json")]);
      try {
        expect(writeAtomic(dir, "hook-state.json", '{"a":1}')).toBe(true);
      } finally {
        execFileSync("chflags", ["-h", "0", join(dir, "hook-state.json")]);
      }
    },
  );

  it("a symlink to an outside folder at 0500 is neither followed nor changed", () => {
    const gitDir = temp();
    const outside = temp();
    chmodSync(outside, 0o500);
    try {
      symlinkSync(outside, join(gitDir, "wouldfail"));
      expect(stateDir(gitDir)).toBeNull();
      expect(lstatSync(outside).mode & 0o777).toBe(0o500);
    } finally {
      chmodSync(outside, 0o700);
    }
  });
});

describe("fingerprint and docs-only (M12)", () => {
  it("docs-only means markdown-like files only; requirements.txt and source are not docs", () => {
    expect(isDocsOnly(["README.md", "docs/guide.mdx", "CHANGES.rst"])).toBe(true);
    expect(isDocsOnly(["README.md", "src/a.ts"])).toBe(false);
    expect(isDocsOnly(["requirements.txt"])).toBe(false);
    expect(isDocsOnly(["vendor/"])).toBe(false);
  });

  it("hashes raw bytes; marks symlinks, unreadable, missing and outside files without throwing", () => {
    const root = temp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "x");
    symlinkSync("/etc/hosts", join(root, "src", "link.ts"));
    writeFileSync(join(root, "src", "locked.ts"), "secret");
    chmodSync(join(root, "src", "locked.ts"), 0o000);
    const outside = temp();
    writeFileSync(join(outside, "b.ts"), "y");
    symlinkSync(outside, join(root, "out"));
    const marker = (path: string) => pathMarker(root, path, nodeFingerprintFs);
    expect(marker("src/a.ts")).toMatch(/^[0-9a-f]{64}$/);
    expect(marker("src/link.ts")).toBe("link:/etc/hosts");
    expect(marker("src/locked.ts")).toBe(
      process.getuid?.() === 0 ? marker("src/locked.ts") : "unreadable",
    );
    expect(marker("src/missing.ts")).toBe("absent");
    expect(marker("out/b.ts")).toBe("outside");
    expect(marker("../x")).toBe("unsafe");
    expect(marker("nested/")).toBe("nested-repo");
    chmodSync(join(root, "src", "locked.ts"), 0o600);
  });

  it("changes when any changed path's bytes, the base or the version change", () => {
    const root = temp();
    writeFileSync(join(root, "a.ts"), "one");
    const fp = (base = "b".repeat(40), version = "0.1.0") =>
      hookFingerprint({ root, base, version, paths: ["a.ts", "gone.ts"] });
    const first = fp();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(fp()).toBe(first);
    expect(fp("c".repeat(40))).not.toBe(first);
    expect(fp(undefined, "0.1.1")).not.toBe(first);
    writeFileSync(join(root, "a.ts"), "two");
    expect(fp()).not.toBe(first);
  });
});
