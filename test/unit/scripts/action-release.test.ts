// TC-REL-008 (phase 7 dry run), TC-ACT-032: the pure pieces of the wouldfail-action release.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { dryRun, tamperedAssets, verifyThenCommit } from "../../../scripts/action-release.mjs";
import { bundleOptions } from "../../../scripts/build.mjs";
import { ROOT } from "../../../scripts/lib/common.mjs";
import {
  gitCommitSha,
  gitDate,
  pureCommitSha,
  RELEASE_IDENTITY,
} from "../../../scripts/lib/release-commit.mjs";
import {
  actionRepoFiles,
  bundledPackages,
  compareAssets,
  noticesFor,
  readTree,
  treeTar,
  writeTree,
} from "../../../scripts/lib/release-tree.mjs";
import { gunzip, gzip, pathProblem, readTar, tarFiles } from "../../../scripts/lib/tar.mjs";

const temps: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-release-test-"));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const DATE = "2026-12-21T10:00:00Z";

function sampleTree(version = "0.1.0"): Map<string, Buffer> {
  return new Map([
    ["action.yml", Buffer.from("name: wouldfail\n")],
    ["LICENSE", Buffer.from("MIT\n")],
    ["README.md", Buffer.from("# wouldfail-action\n")],
    // "dist.txt" sorts before the "dist" tree in git's order ('.' < '/'), but after it by name.
    ["dist.txt", Buffer.from("ordering probe\n")],
    ["dist/index.mjs", Buffer.from('const VERSION = "0.1.0";\n'.repeat(50))],
    [
      "dist/package.json",
      Buffer.from(`{"name":"wouldfail","version":"${version}","private":true}\n`),
    ],
    ["dist/python/wouldfail_helper.py", Buffer.from("print('x')\n")],
  ]);
}

function entries(tree: Map<string, Buffer>) {
  return [...tree].map(([path, data]) => ({ path, data }));
}

describe("deterministic tar (action-dist-<x>.tar.gz)", () => {
  it("gives the same bytes for any input order and round-trips", () => {
    const list = entries(sampleTree());
    const a = tarFiles(list);
    const b = tarFiles([...list].reverse());
    expect(a.equals(b)).toBe(true);
    expect(readTar(a).map((e) => e.path)).toEqual([...sampleTree().keys()].sort());
    expect(readTar(a).find((e) => e.path === "dist/index.mjs")?.data).toEqual(
      sampleTree().get("dist/index.mjs"),
    );
  });

  it("writes fixed mode, owner and mtime, readable by the system tar", () => {
    const listing = execFileSync("tar", ["-tvf", "-"], {
      input: tarFiles(entries(sampleTree())),
      encoding: "utf8",
    });
    expect(listing).toContain("dist/python/wouldfail_helper.py");
    expect(listing).toMatch(/-rw-r--r--/);
    expect(listing).toMatch(/1970/);
  });

  it("pins the gzip header (mtime 0, OS = Unix) and round-trips", () => {
    const tar = tarFiles(entries(sampleTree()));
    const gz = gzip(tar);
    expect(gz.readUInt32LE(4)).toBe(0);
    expect(gz[9]).toBe(3);
    expect(gunzip(gz).equals(tar)).toBe(true);
  });

  it("refuses unsafe or unportable paths", () => {
    for (const bad of [
      "../x",
      "/etc/passwd",
      "a//b",
      "a/./b",
      "a\\b",
      "x\n",
      "é",
      "a".repeat(101),
    ]) {
      expect(pathProblem(bad), bad).not.toBeNull();
      expect(() => tarFiles([{ path: bad, data: Buffer.alloc(0) }])).toThrow();
    }
    expect(pathProblem("dist/python/wouldfail_helper.py")).toBeNull();
    expect(() =>
      tarFiles([
        { path: "a", data: Buffer.alloc(0) },
        { path: "a", data: Buffer.alloc(1) },
      ]),
    ).toThrow(/duplicate/);
  });

  it("reads strictly: bad checksum, trailing data and other entry types fail", () => {
    const tar = tarFiles(entries(sampleTree()));
    const badSum = Buffer.from(tar);
    badSum[0] = (badSum[0] ?? 0) ^ 1;
    expect(() => readTar(badSum)).toThrow(/checksum/);
    const trailing = Buffer.concat([tar, Buffer.from("x")]);
    trailing[tar.length - 10] = 1;
    expect(() => readTar(trailing)).toThrow();
    const symlink = execFileSync("sh", [
      "-c",
      'cd "$1" && ln -s target link && tar --format=ustar -cf - link',
      "sh",
      temp(),
    ]);
    expect(() => readTar(symlink)).toThrow();
  });
});

describe("compare step (REL-22, TC-REL-008)", () => {
  const good = gzip(treeTar(sampleTree()));

  it("accepts a byte-identical rebuild", () => {
    expect(compareAssets(good, gzip(treeTar(sampleTree())))).toEqual([]);
  });

  it("fails on a flipped byte in the compressed asset", () => {
    const flipped = Buffer.from(good);
    const mid = Math.floor(flipped.length / 2);
    flipped[mid] = (flipped[mid] ?? 0) ^ 1;
    expect(compareAssets(flipped, good)[0]).toMatch(/asset: not a readable gzip stream/);
  });

  it("names the file that differs, is missing or is extra", () => {
    const changed = sampleTree();
    changed.set("dist/index.mjs", Buffer.from("evil\n"));
    changed.delete("README.md");
    changed.set("dist/extra.mjs", Buffer.from("x"));
    const problems = compareAssets(good, gzip(treeTar(changed)));
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^dist\/index\.mjs: differs/),
        expect.stringMatching(/^README\.md: in the asset, missing from the rebuild/),
        expect.stringMatching(/^dist\/extra\.mjs: in the rebuild, missing from the asset/),
      ]),
    );
  });

  it("stops before any commit for every tampered asset", () => {
    for (const { label, asset } of tamperedAssets(good, sampleTree())) {
      let called = false;
      const result = verifyThenCommit({
        asset,
        rebuilt: good,
        tree: sampleTree(),
        date: DATE,
        commit: () => {
          called = true;
          return "x";
        },
      });
      expect(result.problems.length, label).toBeGreaterThan(0);
      expect(result.sha, label).toBeNull();
      expect(called, label).toBe(false);
    }
    const ok = verifyThenCommit({
      asset: good,
      rebuilt: good,
      tree: sampleTree(),
      date: DATE,
      commit: () => "sha",
    });
    expect(ok).toEqual({ problems: [], sha: "sha" });
  });
});

describe("release commit SHA (deterministic orphan commit)", () => {
  it("git plumbing and the plain-JS computation agree, run after run", () => {
    const first = gitCommitSha({ tree: sampleTree(), date: DATE });
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(gitCommitSha({ tree: sampleTree(), date: DATE })).toBe(first);
    expect(pureCommitSha(sampleTree(), DATE)).toBe(first);
    expect(pureCommitSha(new Map([...sampleTree()].reverse()), DATE)).toBe(first);
  });

  it("depends on content, date and version, not on the caller's git identity", () => {
    const base = pureCommitSha(sampleTree(), DATE);
    const changed = sampleTree();
    changed.set("README.md", Buffer.from("other\n"));
    expect(pureCommitSha(changed, DATE)).not.toBe(base);
    expect(pureCommitSha(sampleTree(), "2026-12-21T10:00:01Z")).not.toBe(base);
    expect(pureCommitSha(sampleTree("0.1.1"), DATE)).not.toBe(base);
    expect(pureCommitSha(sampleTree(), "2026-12-21T15:30:00+05:30")).toBe(base);
    const saved = process.env["GIT_AUTHOR_NAME"];
    process.env["GIT_AUTHOR_NAME"] = "someone else";
    try {
      expect(gitCommitSha({ tree: sampleTree(), date: DATE })).toBe(base);
    } finally {
      if (saved === undefined) {
        delete process.env["GIT_AUTHOR_NAME"];
      } else {
        process.env["GIT_AUTHOR_NAME"] = saved;
      }
    }
  });

  it("is an unsigned orphan commit by github-actions[bot] with message v<x>", () => {
    const gitDir = join(temp(), "release.git");
    const sha = gitCommitSha({ tree: sampleTree(), date: DATE, gitDir });
    const raw = execFileSync("git", ["--git-dir", gitDir, "cat-file", "commit", sha], {
      encoding: "utf8",
    });
    expect(raw).not.toMatch(/^parent /m);
    expect(raw).not.toMatch(/gpgsig/);
    expect(raw).toContain(
      `author ${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email}> 1797847200 +0000`,
    );
    expect(raw.endsWith("\n\nv0.1.0\n")).toBe(true);
  });

  it("needs a zone in --date and a complete tree", () => {
    expect(() => gitDate("2026-12-21T10:00:00")).toThrow(/zone/);
    expect(gitDate("2026-12-21T10:00:00Z")).toBe("1797847200 +0000");
    const partial = sampleTree();
    partial.delete("dist/package.json");
    expect(() => pureCommitSha(partial, DATE)).toThrow(/dist\/package\.json/);
  });

  it("reads back a written tree unchanged", () => {
    const dir = temp();
    writeTree(dir, sampleTree());
    expect(pureCommitSha(readTree(dir), DATE)).toBe(pureCommitSha(sampleTree(), DATE));
  });
});

describe("release tree contents (TC-ACT-032)", () => {
  it("takes action-repo/ minus .github/, with LICENSE equal to the main repo's", () => {
    const files = actionRepoFiles(ROOT);
    expect([...files.keys()]).toEqual(
      expect.arrayContaining(["action.yml", "LICENSE", "README.md", "SECURITY.md", "CODEOWNERS"]),
    );
    expect([...files.keys()].some((p) => p.startsWith(".github/") || p.startsWith("dist/"))).toBe(
      false,
    );
    expect(files.get("LICENSE")?.equals(readFileSync(join(ROOT, "LICENSE")))).toBe(true);
  });

  it("generates notices from the metafile's node_modules packages (M-22)", () => {
    const metafile = {
      inputs: {
        "src/a.ts": { bytes: 1, imports: [] },
        "node_modules/picomatch/lib/picomatch.js": { bytes: 1, imports: [] },
        "node_modules/@babel/parser/lib/index.js": { bytes: 1, imports: [] },
      },
      outputs: {},
    };
    expect(bundledPackages(metafile)).toEqual(["@babel/parser", "picomatch"]);
    const text = noticesFor(metafile, "0.1.0");
    expect(text).toMatch(/^## @babel\/parser \S+ \(MIT\)$/m);
    expect(text).toMatch(/^## picomatch \S+ \(MIT\)$/m);
    expect(text).toContain("Permission is hereby granted");
    expect(noticesFor({ inputs: {}, outputs: {} }, "0.1.0")).toContain("no third-party code");
  });
});

describe("dry run (TC-REL-008 phase 7, offline)", () => {
  // A stand-in for buildAction until src/action/main.ts exists: a real esbuild bundle of a module
  // that pulls in a bundled dependency, with the same options and a different output dir each time.
  async function probeBuild(version: string, outdir: string) {
    const options = bundleOptions({
      entryPoints: { index: "src/config/toml.ts" },
      outdir,
      version,
    });
    const { chunkNames: _unused, ...single } = options;
    const result = await build({ ...single, splitting: false });
    if (result.metafile === undefined) {
      throw new Error("no metafile");
    }
    return result.metafile;
  }

  it("passes end to end and never needs the network", async () => {
    const lines: string[] = [];
    const problems = await dryRun({ date: DATE, build: probeBuild, log: (l) => lines.push(l) });
    expect(problems).toEqual([]);
    const text = lines.join("\n");
    expect(text).toMatch(/PASS two clean builds give a byte-identical dist\/index\.mjs/);
    expect(text).toMatch(/PASS tamper: one byte flipped in action-dist\.tar\.gz/);
    expect(text).toMatch(/PASS tamper: one byte flipped in dist\/index\.mjs/);
    expect(text).toMatch(/PASS the release commit SHA is reproducible: [0-9a-f]{40}/);
    expect(text).toMatch(/gh attestation verify .*skipped in dry run/);
  });

  it("fails when the build is not reproducible", async () => {
    let n = 0;
    const flaky = async (_version: string, outdir: string) => {
      n += 1;
      writeFileSync(join(outdir, "index.mjs"), `export const n = ${n};\n`);
      return { inputs: {}, outputs: {} };
    };
    const problems = await dryRun({ date: DATE, build: flaky, log: () => undefined });
    expect(problems.join("\n")).toMatch(/differs between the two builds/);
  });
});
