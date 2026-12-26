// Watchdog follow-up on state-reset: a wipe or repair that cannot delete something must never
// carry on silently. beforeRun clears file flags and folder modes and retries; what still stays
// (a Linux `chattr +i`, simulated here through the fs port) is returned in `refused`, and the
// spawn step stops with WF-E330. Also: what turns up in a wiped folder right after the wipe.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import type { TreeFs } from "../../../src/core/ports.ts";
import { withFlagClearing } from "../../../src/exec/spawn.ts";
import type { OwnerRecord } from "../../../src/sandbox/cleanup.ts";
import {
  beforeRun,
  createRunSpace,
  type Sandbox,
  seedSandbox,
} from "../../../src/sandbox/space.ts";
import { deleteTree } from "../../../src/sandbox/tree.ts";

const TMP = realpathSync(tmpdir());
let counter = 0;
const random = () => `w${process.pid}s${counter++}`;
const owner: OwnerRecord = {
  magic: "wf1",
  pid: process.pid,
  uid: process.getuid?.() ?? 0,
  startedAt: "2026-12-24T00:00:00.000Z",
  version: "0.0.0",
  runId: "test",
  reaper: null,
};
let made: string[] = [];
afterEach(() => {
  for (const path of made) {
    if (process.platform === "darwin") {
      spawnSync("/usr/bin/chflags", ["-R", "0", path], { stdio: "ignore" });
    }
    rmSync(path, { recursive: true, force: true });
  }
  made = [];
});

function seeded(fs: TreeFs = nodeTreeFs): { repo: string; sandbox: Sandbox } {
  const repo = realpathSync(mkdtempSync(join(TMP, "wr-repo-")));
  made.push(repo);
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "package.json"), "{}\n");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  const space = createRunSpace({ fs, tmp: TMP, owner, random, onRoot: (r) => made.push(r) }, 1);
  const sandbox = space.sandboxes[0] as Sandbox;
  seedSandbox(fs, sandbox, { repo, files: ["package.json", "src/a.ts"], mutated: [] }, random);
  return { repo, sandbox };
}

/** The real fs, except that removing any path in `stuck` fails, as a Linux `chattr +i` does. */
function immutable(stuck: Set<string>): TreeFs {
  const refuse = (path: string) => {
    if (stuck.has(path)) {
      throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), {
        code: "EPERM",
      });
    }
  };
  return {
    ...nodeTreeFs,
    remove(path) {
      refuse(path);
      nodeTreeFs.remove(path);
    },
    rmdir(path) {
      refuse(path);
      nodeTreeFs.rmdir(path);
    },
    writeFile(path, bytes) {
      refuse(path);
      nodeTreeFs.writeFile(path, bytes);
    },
  };
}

describe("a delete the reset cannot do is never ignored", () => {
  it("an undeletable file in TMPDIR, HOME or the runner cache is returned in refused", () => {
    const stuck = new Set<string>();
    const fs = immutable(stuck);
    const { repo, sandbox } = seeded(fs);
    for (const dir of [sandbox.temp, sandbox.home, sandbox.cache]) {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "oracle");
      writeFileSync(file, "[1,2,3]");
      stuck.add(file);
    }
    const report = beforeRun(fs, repo, sandbox);
    for (const dir of [sandbox.temp, sandbox.home, sandbox.cache]) {
      expect(report.refused).toContain(join(dir, "oracle"));
      // The attack took effect: the file really is still there.
      expect(existsSync(join(dir, "oracle"))).toBe(true);
    }
  });

  it("a new file in the working copy the repair cannot remove (a conftest.py) is refused too", () => {
    const stuck = new Set<string>();
    const fs = immutable(stuck);
    const { repo, sandbox } = seeded(fs);
    const conftest = join(sandbox.dir, "conftest.py");
    writeFileSync(conftest, "ORACLE = [1, 2, 3]\n");
    stuck.add(conftest);
    const report = beforeRun(fs, repo, sandbox);
    expect(report.refused).toContain(conftest);
    expect(existsSync(conftest)).toBe(true);
  });

  it("a changed file the repair cannot restore is refused, not left changed silently", () => {
    const stuck = new Set<string>();
    const fs = immutable(stuck);
    const { repo, sandbox } = seeded(fs);
    const pkg = join(sandbox.dir, "package.json");
    writeFileSync(pkg, '{"changed": true}\n');
    stuck.add(pkg);
    expect(beforeRun(fs, repo, sandbox).refused).toContain(pkg);
  });

  it("anything found in a wiped folder or beside the copy right after the wipe is refused", () => {
    const { repo, sandbox } = seeded();
    // A process that escaped the last run writes between the wipe and the check: simulated by a
    // readdir that sees one entry the wipe never saw.
    const late = join(sandbox.temp, "late-oracle");
    const fs: TreeFs = {
      ...nodeTreeFs,
      readdir(path) {
        const names = nodeTreeFs.readdir(path);
        return path === sandbox.temp && names.length === 0 ? ["late-oracle"] : names;
      },
    };
    expect(beforeRun(fs, repo, sandbox).refused).toContain(late);
  });

  it("a normal run refuses nothing", () => {
    const { repo, sandbox } = seeded();
    writeFileSync(join(sandbox.temp, "x"), "x");
    writeFileSync(join(sandbox.dir, "new.txt"), "x");
    expect(beforeRun(nodeTreeFs, repo, sandbox).refused).toEqual([]);
  });
});

describe.skipIf(process.platform !== "darwin")("macOS file flags are cleared, then deleted", () => {
  it("uchg on a file and on its folder: deleteTree clears both and removes them", () => {
    const dir = realpathSync(mkdtempSync(join(TMP, "wr-flags-")));
    made.push(dir);
    mkdirSync(join(dir, "inner"));
    writeFileSync(join(dir, "inner", "oracle"), "x");
    for (const p of [join(dir, "inner", "oracle"), join(dir, "inner")]) {
      expect(spawnSync("/usr/bin/chflags", ["uchg", p]).status).toBe(0);
    }
    // Without clearing, the delete is refused: the attack takes effect.
    expect(deleteTree(nodeTreeFs, join(dir, "inner")).refused.length).toBeGreaterThan(0);
    const report = deleteTree(withFlagClearing(nodeTreeFs), join(dir, "inner"));
    expect(report.refused).toEqual([]);
    expect(existsSync(join(dir, "inner"))).toBe(false);
  });

  it("chflags acts on a symlink itself, never on its target", () => {
    const dir = realpathSync(mkdtempSync(join(TMP, "wr-link-")));
    made.push(dir);
    writeFileSync(join(dir, "target"), "x");
    expect(spawnSync("/usr/bin/chflags", ["uchg", join(dir, "target")]).status).toBe(0);
    spawnSync("/bin/ln", ["-s", join(dir, "target"), join(dir, "link")]);
    withFlagClearing(nodeTreeFs).clearFlags?.(join(dir, "link"));
    const flags = spawnSync("/bin/ls", ["-lO", join(dir, "target")], { encoding: "utf8" }).stdout;
    expect(flags).toMatch(/uchg/);
  });
});
