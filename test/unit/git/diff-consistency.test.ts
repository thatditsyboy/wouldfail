// git diff consistency checks (SEC-23 spirit, Q5 floor): when the raw, numstat and patch outputs of
// one diff disagree, wouldfail refuses to guess the scope (WF-E401) instead of dropping a file.
import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../src/core/errors.ts";
import { buildDiffFiles } from "../../../src/git/diff.ts";

const z = (...parts: string[]) => Buffer.from(`${parts.join("\0")}\0`, "utf8");
const rawEntry = (status: string, path: string) => [
  `:100644 100644 ${"a".repeat(7)} ${"b".repeat(7)} ${status}`,
  path,
];
const section = (path: string) =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+y\n`;
const patch = (...paths: string[]) => Buffer.from(paths.map(section).join(""), "latin1");

function refuses(build: () => unknown, what: RegExp): void {
  try {
    build();
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(WouldfailError);
    expect((error as WouldfailError).code).toBe("WF-E401");
    expect((error as WouldfailError).message).toMatch(what);
  }
}

describe("buildDiffFiles refuses inconsistent git output", () => {
  it("accepts a consistent modify", () => {
    const files = buildDiffFiles(z(...rawEntry("M", "a.ts")), z("1\t1\ta.ts"), patch("a.ts"));
    expect(files).toMatchObject([{ path: "a.ts", status: "modified", changedLines: [1] }]);
  });

  it("a patch section for a path git did not list", () => {
    refuses(
      () => buildDiffFiles(z(...rawEntry("M", "a.ts")), z("1\t1\ta.ts"), patch("a.ts", "b.ts")),
      /matches no changed path/,
    );
  });

  it("a listed path with no patch section", () => {
    refuses(
      () =>
        buildDiffFiles(
          z(...rawEntry("M", "a.ts"), ...rawEntry("M", "b.ts")),
          z("1\t1\ta.ts", "1\t1\tb.ts"),
          patch("a.ts"),
        ),
      /has no patch section/,
    );
  });

  it("an unknown status letter", () => {
    refuses(
      () => buildDiffFiles(z(...rawEntry("X", "a.ts")), z("1\t1\ta.ts"), patch("a.ts")),
      /unexpected status X/,
    );
  });

  it("numstat and raw disagreeing on a path or a count", () => {
    refuses(
      () => buildDiffFiles(z(...rawEntry("M", "a.ts")), z("1\t1\tb.ts"), patch("a.ts")),
      /numstat and raw paths|matches no changed path/,
    );
    refuses(
      () =>
        buildDiffFiles(z(...rawEntry("M", "a.ts")), z("1\t1\ta.ts", "1\t1\tb.ts"), patch("a.ts")),
      /1 raw and 2 numstat entries/,
    );
  });
});
