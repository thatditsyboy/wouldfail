import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import {
  deleteRoot,
  isRootPath,
  OWNER_FILE,
  type OwnerRecord,
  parseOwner,
  sweepStale,
} from "../../../src/sandbox/cleanup.ts";
import { describeGuardDiff, guardDiff, snapshotGuard } from "../../../src/sandbox/guard.ts";
import { createRunSpace, trashRunSpace } from "../../../src/sandbox/space.ts";

const TMP = realpathSync(tmpdir());
let counter = 0;
const random = () => `r${process.pid}x${counter++}`;

const owner = (pid = process.pid, reaper: OwnerRecord["reaper"] = null): OwnerRecord => ({
  magic: "wf1",
  pid,
  uid: process.getuid?.() ?? 0,
  startedAt: "2026-12-11T00:00:00.000Z",
  version: "0.0.0",
  runId: "test",
  reaper,
});

let made: string[] = [];
afterEach(() => {
  for (const path of made) {
    rmSync(path, { recursive: true, force: true });
  }
  made = [];
});

describe("cleanup and the stale sweep (SEC-26, TC-CLN-006, TC-CLN-008, TC-CLN-009, TC-CLN-024, R-PM6)", () => {
  it("TC-SEC-039: deletes a root through an lstat walk and never follows a swapped symlink", () => {
    const root = realpathSync(mkdtempSync(join(TMP, "tmp-")));
    const home = realpathSync(mkdtempSync(join(TMP, "fakehome-")));
    made.push(root, home);
    writeFileSync(join(home, "id_rsa"), "key");
    mkdirSync(join(root, "w", "src"), { recursive: true });
    rmSync(join(root, "w", "src"), { recursive: true });
    symlinkSync(home, join(root, "w", "src"));
    const report = deleteRoot(nodeTreeFs, root, TMP);
    expect(report.refused).toEqual([]);
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(join(home, "id_rsa"), "utf8")).toBe("key");
  });

  it("TC-CLN-009: refuses a root that is not a tmp-* dir directly under the temp dir", () => {
    const other = realpathSync(mkdtempSync(join(TMP, "keepme-")));
    made.push(other);
    expect(deleteRoot(nodeTreeFs, other, TMP).refused).toEqual([other]);
    expect(deleteRoot(nodeTreeFs, "/etc", TMP).refused).toEqual(["/etc"]);
    expect(existsSync(other)).toBe(true);
    // A tmp-* name that is itself a symlink to elsewhere resolves to another path: refused.
    const link = join(TMP, `tmp-link${process.pid}`);
    symlinkSync(other, link);
    made.push(link);
    expect(deleteRoot(nodeTreeFs, link, TMP).refused).toEqual([link]);
    expect(existsSync(other)).toBe(true);
  });

  it("TC-CLN-006, TC-CLN-024: sweeps only dead, reaper-less roots of this uid with a valid owner file", () => {
    const tmp = realpathSync(mkdtempSync(join(TMP, "sweep-")));
    made.push(tmp);
    const mk = (name: string, content: string | null) => {
      mkdirSync(join(tmp, name));
      if (content !== null) {
        writeFileSync(join(tmp, name, OWNER_FILE), content);
      }
    };
    const dead = 999_999;
    const record = (o: OwnerRecord) => JSON.stringify(o);
    mk("tmp-noowner", null);
    mk("tmp-live", record(owner(process.pid)));
    mk("tmp-otheruid", record({ ...owner(dead), uid: (process.getuid?.() ?? 0) + 1 }));
    mk("tmp-badmagic", JSON.stringify({ ...owner(dead), magic: "nope" }));
    mk("tmp-reaperalive", record(owner(dead, { pid: 4242, start: "s" })));
    mk("tmp-control", record(owner(dead, { pid: 4343, start: "gone" })));
    mk("tmp-plain", record(owner(dead)));
    mk("other-dir", record(owner(dead)));
    const swept = sweepStale({
      fs: nodeTreeFs,
      tmp,
      uid: process.getuid?.() ?? 0,
      pidAlive: (pid) => pid === process.pid,
      sameProcess: (pid, start) => pid === 4242 && start === "s",
    });
    expect(swept).toEqual(["tmp-control", "tmp-plain"]);
    for (const kept of [
      "tmp-noowner",
      "tmp-live",
      "tmp-otheruid",
      "tmp-badmagic",
      "tmp-reaperalive",
      "other-dir",
    ]) {
      expect(existsSync(join(tmp, kept))).toBe(true);
    }
  });

  it("parses owner files defensively", () => {
    expect(parseOwner(null)).toBeNull();
    expect(parseOwner(Buffer.from("{"))).toBeNull();
    expect(parseOwner(Buffer.from("null"))).toBeNull();
    expect(parseOwner(Buffer.from(JSON.stringify(owner())))?.magic).toBe("wf1");
    expect(parseOwner(Buffer.alloc(5000, 32))).toBeNull();
  });

  it("R-PM6: a signal renames each root to a fresh neutral trash name", () => {
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: () => undefined },
      2,
    );
    const roots = [space.control, ...space.sandboxes.map((s) => s.root)];
    const trash = trashRunSpace(nodeTreeFs, space, () => `T${random().replace(/\D/g, "")}`);
    made.push(...trash);
    for (const root of roots) {
      expect(existsSync(root)).toBe(false);
    }
    for (const name of trash) {
      expect(isRootPath(name, TMP)).toBe(true);
      expect(existsSync(join(name, OWNER_FILE))).toBe(true);
    }
  });
});

describe("working-tree guard (TC-EXE-044, TC-SEC-034)", () => {
  let repo = "";
  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(TMP, "guard-")));
    made.push(repo);
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    writeFileSync(join(repo, ".git", "config"), "[core]\n");
    writeFileSync(join(repo, "a.ts"), "x");
  });

  it("flags changed files, git config and new hooks by class", () => {
    const before = snapshotGuard(nodeTreeFs, repo, join(repo, ".git"), ["a.ts"]);
    expect(
      guardDiff(before, snapshotGuard(nodeTreeFs, repo, join(repo, ".git"), ["a.ts"])),
    ).toEqual([]);
    writeFileSync(join(repo, "a.ts"), "y");
    writeFileSync(join(repo, ".git", "config"), "[core]\nhooksPath=/tmp/evil\n");
    writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    const diff = guardDiff(before, snapshotGuard(nodeTreeFs, repo, join(repo, ".git"), ["a.ts"]));
    expect(diff).toEqual(["git:config", "git:hooks/pre-commit", "tree:a.ts"]);
    expect(describeGuardDiff(diff)).toBe(
      "1 changed file(s) in your working tree and git metadata (config, hooks/pre-commit)",
    );
  });
});
