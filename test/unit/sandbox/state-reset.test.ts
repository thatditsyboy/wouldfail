// PE-23, PE-24, PE-25 item 1, PE-31: nothing a test writes in the sandbox, TMPDIR, an isolated
// HOME, pycache, the runner's cache or a node_modules cache folder survives into the next run.
// One step does it (`beforeRun`), together with the P4-D16 write batch. Only baseline run 2
// keeps run 1's TMPDIR (N-B6-1).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import type { OwnerRecord } from "../../../src/sandbox/cleanup.ts";
import {
  beforeRun,
  createRunSpace,
  resetSandbox,
  type Sandbox,
  seedSandbox,
} from "../../../src/sandbox/space.ts";

const TMP = realpathSync(tmpdir());
let counter = 0;
const random = () => `r${process.pid}s${counter++}`;
const owner: OwnerRecord = {
  magic: "wf1",
  pid: process.pid,
  uid: process.getuid?.() ?? 0,
  startedAt: "2026-12-23T00:00:00.000Z",
  version: "0.0.0",
  runId: "test",
  reaper: null,
};
let made: string[] = [];
afterEach(() => {
  for (const path of made) {
    rmSync(path, { recursive: true, force: true });
  }
  made = [];
});

function seeded(): { repo: string; sandbox: Sandbox } {
  const repo = realpathSync(mkdtempSync(join(TMP, "sr-repo-")));
  made.push(repo);
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "test"));
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "package.json"), "{}\n");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "test", "a.test.ts"), "// t\n");
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  const space = createRunSpace(
    { fs: nodeTreeFs, tmp: TMP, owner, random, onRoot: (r) => made.push(r) },
    1,
  );
  const sandbox = space.sandboxes[0] as Sandbox;
  seedSandbox(
    nodeTreeFs,
    sandbox,
    { repo, files: ["package.json", "src/a.ts", "test/a.test.ts"], mutated: ["src/a.ts"] },
    random,
  );
  return { repo, sandbox };
}

/** What a hollow test leaves behind to keep an oracle between runs, in every place it can. */
function plant(sandbox: Sandbox): void {
  writeFileSync(join(sandbox.dir, "test", ".oracle"), "[1,2,3]");
  writeFileSync(join(sandbox.dir, "src", "a.ts"), "export const a = 99;\n");
  writeFileSync(join(sandbox.temp, "oracle"), "x");
  writeFileSync(join(sandbox.home, ".oracle"), "x");
  writeFileSync(join(sandbox.pycache, "oracle"), "x");
  mkdirSync(sandbox.cache, { recursive: true });
  writeFileSync(join(sandbox.cache, "transform-abc"), "poisoned");
  mkdirSync(join(sandbox.dir, "node_modules", ".cache", "tool"), { recursive: true });
  writeFileSync(join(sandbox.dir, "node_modules", ".cache", "tool", "oracle"), "x");
  writeFileSync(join(sandbox.root, ".oracle-beside"), "x");
}

describe("beforeRun: nothing a test wrote survives into the next run", () => {
  it("removes the oracle from the sandbox, TMPDIR, HOME, pycache, runner cache and node_modules caches", () => {
    const { repo, sandbox } = seeded();
    plant(sandbox);
    const report = beforeRun(nodeTreeFs, repo, sandbox);
    expect(report.removed).toContain("test/.oracle");
    expect(existsSync(join(sandbox.dir, "test", ".oracle"))).toBe(false);
    expect(readFileSync(join(sandbox.dir, "src", "a.ts"), "utf8")).toMatch(
      /^export const a = 1;\n/,
    );
    for (const dir of [sandbox.temp, sandbox.home, sandbox.pycache, sandbox.cache]) {
      expect(readdirSync(dir), dir).toEqual([]);
    }
    expect(existsSync(join(sandbox.dir, "node_modules", ".cache"))).toBe(false);
    expect(existsSync(join(sandbox.root, ".oracle-beside"))).toBe(false);
    // The installed package is still reachable, and nothing in the user's repo changed.
    expect(readFileSync(join(sandbox.dir, "node_modules", "dep", "index.js"), "utf8")).toBe(
      "module.exports = 1;\n",
    );
    expect(readFileSync(join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
  });

  it("baseline run 2 keeps run 1's TMPDIR, and only that (N-B6-1)", () => {
    const { repo, sandbox } = seeded();
    plant(sandbox);
    beforeRun(nodeTreeFs, repo, sandbox, { keepTemp: true });
    expect(readdirSync(sandbox.temp)).toEqual(["oracle"]);
    expect(existsSync(join(sandbox.dir, "test", ".oracle"))).toBe(false);
    for (const dir of [sandbox.home, sandbox.pycache, sandbox.cache]) {
      expect(readdirSync(dir), dir).toEqual([]);
    }
  });

  it("the write batch runs in the same step: every mutable file is fresh and padded", () => {
    const { repo, sandbox } = seeded();
    sandbox.writer?.write("src/a.ts", Buffer.from("export const a = 2;\n"));
    beforeRun(nodeTreeFs, repo, sandbox);
    expect(readFileSync(join(sandbox.dir, "src", "a.ts"), "utf8")).toMatch(
      /^export const a = 2;\n/,
    );
    // A second step with nothing staged: the original, and the repair finds nothing to do.
    const again = beforeRun(nodeTreeFs, repo, sandbox);
    expect([again.removed, again.restored]).toEqual([[], []]);
    expect(readFileSync(join(sandbox.dir, "src", "a.ts"), "utf8")).toMatch(
      /^export const a = 1;\n/,
    );
  });

  it("the first mutant's step does all that resetSandbox did after baseline run 2, and more", () => {
    // Two sandboxes in the same state after a keepTemp baseline run 2 that a test dirtied: one
    // gets the old post-baseline resetSandbox, the other only the next run's beforeRun.
    const a = seeded();
    const b = seeded();
    for (const s of [a, b]) {
      beforeRun(nodeTreeFs, s.repo, s.sandbox, { keepTemp: true });
      plant(s.sandbox);
      // The decoy load file a baseline run names (never created by wouldfail; a test could).
      writeFileSync(join(s.sandbox.root, ".decoy-load"), "x");
    }
    resetSandbox(nodeTreeFs, a.repo, a.sandbox);
    beforeRun(nodeTreeFs, b.repo, b.sandbox);
    const state = (s: Sandbox) => ({
      root: readdirSync(s.root).sort(),
      temp: readdirSync(s.temp),
      home: readdirSync(s.home),
      pycache: readdirSync(s.pycache),
      cache: readdirSync(s.cache),
      oracle: existsSync(join(s.dir, "test", ".oracle")),
      nmCache: existsSync(join(s.dir, "node_modules", ".cache")),
    });
    expect(state(b.sandbox)).toEqual(state(a.sandbox));
    expect(state(b.sandbox).root).not.toContain(".decoy-load");
    // And more: the write batch ran, so the mutable file is fresh (the reset alone left it as
    // the pristine bytes).
    expect(readFileSync(join(b.sandbox.dir, "src", "a.ts"), "utf8")).toMatch(
      /^export const a = 1;\n/,
    );
  });
});
