// "Partial clones (WF-E329)": the pieces that do not need a real clone.
import { describe, expect, it } from "vitest";
import { ERROR_CATALOGUE } from "../../../src/core/errors.ts";
import {
  isPartialClone,
  objectFailure,
  partialCloneError,
  revisionsOf,
} from "../../../src/git/objects.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
/** A branch name that runs a command if pasted unquoted into a shell. */
const HOSTILE = ["x;touch$", "{IFS}pwned"].join("");

const fake = (
  config: Record<string, string>,
  missing: string[] = [],
  shas: Record<string, string> = {},
) => ({
  run(args: readonly string[]) {
    if (args[0] === "rev-parse") {
      const rev = (args[args.length - 1] as string).replace(/\^\{commit\}$/, "");
      const sha = shas[rev];
      return { status: sha === undefined ? 1 : 0, stdout: Buffer.from(sha ?? "") };
    }
    if (args[0] === "config" && args[1] === "--get") {
      const v = config[args[2] as string];
      return { status: v === undefined ? 1 : 0, stdout: Buffer.from(v ?? "") };
    }
    if (args[0] === "config" && args[1] === "--get-regexp") {
      const lines = Object.entries(config).filter(([k]) => /^remote\..*\.promisor$/.test(k));
      return {
        status: lines.length === 0 ? 1 : 0,
        stdout: Buffer.from(lines.map(([k, v]) => `${k} ${v}`).join("\n")),
      };
    }
    if (args[0] === "rev-list") {
      return { status: 0, stdout: Buffer.from(missing.map((m) => `?${m}`).join("\n")) };
    }
    return { status: 1, stdout: Buffer.alloc(0) };
  },
});

describe("WF-E329 pieces", () => {
  it("is a repo-class, exit-3 code", () => {
    expect(ERROR_CATALOGUE["WF-E329"]).toMatchObject({ exitCode: 3, errorClass: "repo" });
  });

  it("reads revisions after --end-of-options, up to --", () => {
    expect(revisionsOf(["diff", "-M", "--end-of-options", "abc", "def", "--", "x"])).toEqual([
      "abc",
      "def",
    ]);
    expect(revisionsOf(["cat-file", "--batch"])).toEqual([]);
  });

  it("detects a partial clone by its configuration, either form", () => {
    expect(isPartialClone(fake({ "extensions.partialclone": "origin" }))).toBe(true);
    expect(isPartialClone(fake({ "remote.origin.promisor": "true" }))).toBe(true);
    expect(isPartialClone(fake({}))).toBe(false);
  });

  it("prints the resolved shas in the hint, never the ref names", () => {
    const fallback = new Error("x") as never;
    const args = ["diff", "--end-of-options", "main", HOSTILE, "--"];
    const shas = { main: SHA_A, [HOSTILE]: SHA_B };
    const partial = fake({ "extensions.partialclone": "origin" }, ["deadbeef"], shas);
    const e = objectFailure(partial, args, fallback);
    expect(e.code).toBe("WF-E329");
    expect(e.hint).toContain(`\`git diff -M --stat ${SHA_A} ${SHA_B}\``);
    expect(`${e.message} ${e.hint}`).not.toContain("main");
    expect(`${e.message} ${e.hint}`).not.toContain("pwned");
  });

  it("describes the step in words when a revision does not resolve to a full sha", () => {
    const fallback = new Error("x") as never;
    const args = ["diff", "--end-of-options", "main", HOSTILE, "--"];
    for (const shas of [{ main: SHA_A }, { main: SHA_A, [HOSTILE]: "abc123" }]) {
      const partial = fake({ "extensions.partialclone": "origin" }, ["deadbeef"], shas);
      const e = objectFailure(partial, args, fallback);
      expect(e.code).toBe("WF-E329");
      expect(e.hint).not.toMatch(/`git diff -M --stat \S/);
      expect(e.hint).toContain("between the base and head commits");
      expect(e.hint).not.toContain("pwned");
    }
    expect(partialCloneError(["main", "feature"], 1).hint).not.toContain("main");
  });

  it("only blames the clone when an object is missing", () => {
    const fallback = new Error("x") as never;
    const args = ["diff", "--end-of-options", "main", "feature", "--"];
    // A partial clone with nothing missing: some other failure, left as it was.
    expect(objectFailure(fake({ "extensions.partialclone": "origin" }), args, fallback)).toBe(
      fallback,
    );
    // Not a partial clone: never WF-E329, whatever git said.
    expect(objectFailure(fake({}, ["deadbeef"]), args, fallback)).toBe(fallback);
    expect(partialCloneError([], 3).message).toContain("3 objects");
  });
});
