// A 250,000-line generated file (snapshot, lockfile, bundle) in one diff: the patch parser and the
// section pairing must not spread its lines into a call (RangeError past ~10^5 arguments), and must
// stay well inside the time a lockfile update can afford.
import { describe, expect, it } from "vitest";
import { buildDiffFiles } from "../../../src/git/diff.ts";

const N = 250_000;
const z = (...parts: string[]) => Buffer.from(`${parts.join("\0")}\0`, "utf8");
const raw = (status: string, path: string, mode = "100644") => [
  `:${status === "A" ? "000000" : mode} ${status === "D" ? "000000" : mode} ${"a".repeat(7)} ${"b".repeat(7)} ${status}`,
  path,
];
const lines = (sign: string) => `${sign}${sign === "+" ? "new" : "old"}\n`.repeat(N);
const header = (path: string, from: string, to: string) =>
  `diff --git a/${path} b/${path}\n${from === "/dev/null" ? "new file mode 100644\n" : ""}${to === "/dev/null" ? "deleted file mode 100644\n" : ""}index 1..2\n--- ${from}\n+++ ${to}\n`;

function timed<T>(build: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = build();
  return { value, ms: performance.now() - start };
}

describe(`a diff with ${N} changed lines in one file`, () => {
  it("added: every line is a changed line", () => {
    const patch = `${header("big.snap", "/dev/null", "b/big.snap")}@@ -0,0 +1,${N} @@\n${lines("+")}`;
    const { value, ms } = timed(() =>
      buildDiffFiles(z(...raw("A", "big.snap")), z(`${N}\t0\tbig.snap`), Buffer.from(patch)),
    );
    expect(value[0]?.status).toBe("added");
    expect(value[0]?.changedLines.length).toBe(N);
    expect(value[0]?.changedLines[N - 1]).toBe(N);
    expect(ms).toBeLessThan(2000);
  });

  it("removed: a deleted file has no new-side lines", () => {
    const patch = `${header("big.snap", "a/big.snap", "/dev/null")}@@ -1,${N} +0,0 @@\n${lines("-")}`;
    const { value, ms } = timed(() =>
      buildDiffFiles(z(...raw("D", "big.snap")), z(`0\t${N}\tbig.snap`), Buffer.from(patch)),
    );
    expect(value[0]).toMatchObject({ status: "deleted", changedLines: [] });
    expect(ms).toBeLessThan(2000);
  });

  it("rewritten: removed and added in one hunk", () => {
    const patch = `${header("package-lock.json", "a/package-lock.json", "b/package-lock.json")}@@ -1,${N} +1,${N} @@\n${lines("-")}${lines("+")}`;
    const { value, ms } = timed(() =>
      buildDiffFiles(
        z(...raw("M", "package-lock.json")),
        z(`${N}\t${N}\tpackage-lock.json`),
        Buffer.from(patch),
      ),
    );
    expect(value[0]?.changedLines.length).toBe(N);
    expect(ms).toBeLessThan(2000);
  });
});
