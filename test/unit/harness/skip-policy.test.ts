/** Named skips: under CI an unlisted skip fails, and so does a stale allowlist entry. */
import { describe, expect, it } from "vitest";
import { type AllowedSkip, skipProblems } from "../../harness/skip-policy.ts";

const HEAVY: AllowedSkip = {
  file: "test/integration/hook-b6.test.ts",
  fullName: "suite > heavy case",
  reason: "needs WOULDFAIL_TEST_HEAVY=1",
  gate: "P9-12",
  ruling: "Named skips",
  runsWhenEnv: "WOULDFAIL_TEST_HEAVY",
};
const DEMO: AllowedSkip = {
  file: "test/e2e/demo-signal.test.ts",
  fullName: "suite > demo time",
  reason: "load",
  gate: "P9-11",
  ruling: "Named skips",
  loadDependent: true,
};
const skip = (file: string, name: string) => ({
  file,
  name,
  fullName: `suite > ${name}`,
  note: "x",
});
const tests = new Set(["test/unit/a.test.ts > suite > chflags"]);
const files = new Set([HEAVY.file, DEMO.file, "test/unit/a.test.ts"]);

describe("skipProblems", () => {
  it("passes when every skip is listed and every entry matches", () => {
    const skipped = [skip(HEAVY.file, "heavy case"), skip(DEMO.file, "demo time")];
    expect(
      skipProblems({ skipped, allowlist: [HEAVY, DEMO], files, env: {}, platform: "linux", tests }),
    ).toEqual([]);
  });
  it("fails an unlisted skip, naming it", () => {
    const skipped = [skip(HEAVY.file, "heavy case"), skip("test/unit/a.test.ts", "python case")];
    const problems = skipProblems({
      skipped,
      allowlist: [HEAVY],
      files,
      env: {},
      platform: "linux",
      tests,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/unit/a.test.ts > suite > python case");
  });
  it("fails a stale entry, except a load-dependent one or one whose env is set", () => {
    expect(
      skipProblems({
        skipped: [],
        allowlist: [HEAVY],
        files,
        env: {},
        platform: "linux",
        tests,
      })[0],
    ).toContain("matches no skipped test");
    expect(
      skipProblems({ skipped: [], allowlist: [DEMO], files, env: {}, platform: "linux", tests }),
    ).toEqual([]);
    expect(
      skipProblems({
        skipped: [],
        allowlist: [HEAVY],
        files,
        env: { WOULDFAIL_TEST_HEAVY: "1" },
        platform: "linux",
        tests,
      }),
    ).toEqual([]);
  });
  it("an entry whose env is set no longer covers its skip: the test must run", () => {
    const skipped = [skip(HEAVY.file, "heavy case")];
    const env = { WOULDFAIL_TEST_HEAVY: "1" };
    const problems = skipProblems({
      skipped,
      allowlist: [HEAVY],
      files,
      env,
      platform: "linux",
      tests,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("skipped and not on test/skip-allowlist.json");
    expect(problems[0]).toContain("hook-b6.test.ts > suite > heavy case");
    // Unset, the same skip is allowed.
    expect(
      skipProblems({ skipped, allowlist: [HEAVY], files, env: {}, platform: "linux", tests }),
    ).toEqual([]);
  });
  it("an it.todo needs an entry like a skip (C13), and an entry covers it", () => {
    const todo = { ...skip("test/unit/a.test.ts", "row not built"), todo: true };
    const problems = skipProblems({
      skipped: [todo],
      allowlist: [],
      files,
      env: {},
      platform: "linux",
      tests,
    });
    expect(problems[0]).toContain("todo and not on test/skip-allowlist.json");
    const entry = { ...DEMO, file: todo.file, fullName: todo.fullName, loadDependent: false };
    expect(
      skipProblems({
        skipped: [todo],
        allowlist: [entry],
        files,
        env: {},
        platform: "linux",
        tests,
      }),
    ).toEqual([]);
  });

  it("an entry for one platform covers the skip elsewhere, and there the test must run", () => {
    const mac: AllowedSkip = {
      file: "test/unit/a.test.ts",
      fullName: "suite > chflags",
      reason: "chflags exists only on macOS",
      gate: "the macOS leg",
      ruling: "Named skips",
      platform: "darwin",
    };
    const at = (platform: string, skipped: ReturnType<typeof skip>[]) =>
      skipProblems({ skipped, allowlist: [mac], files, env: {}, platform, tests });
    const skipped = [skip(mac.file, "chflags")];
    expect(at("linux", skipped)).toEqual([]);
    expect(at("linux", [])[0]).toContain("matches no skipped test");
    expect(at("darwin", [])).toEqual([]);
    expect(at("darwin", skipped)[0]).toContain("skipped and not on");
    // On macOS an entry whose test was renamed or removed is stale, and so is any other entry there.
    const renamed = { ...mac, fullName: "suite > old name" };
    const macRun = { skipped: [], files, env: {}, platform: "darwin", tests };
    expect(skipProblems({ ...macRun, allowlist: [renamed] })[0]).toContain("names no test");
    expect(skipProblems({ ...macRun, allowlist: [HEAVY] })[0]).toContain("matches no skipped test");
    // It covers that one test only: another macOS-only skip still fails on Linux until it is listed.
    const other = skip(mac.file, "sandbox-exec");
    expect(at("linux", [...skipped, other])).toEqual([
      expect.stringContaining("skipped and not on test/skip-allowlist.json: test/unit/a.test.ts"),
    ]);
  });

  it("does not call an entry stale when its file was not in the run", () => {
    expect(
      skipProblems({
        skipped: [],
        allowlist: [HEAVY],
        files: new Set(),
        env: {},
        platform: "linux",
        tests,
      }),
    ).toEqual([]);
  });
  it("fails an entry missing its reason, gate or ruling", () => {
    const bare = { ...DEMO, ruling: " " };
    expect(
      skipProblems({
        skipped: [skip(DEMO.file, "demo time")],
        allowlist: [bare],
        files,
        env: {},
        platform: "linux",
        tests,
      })[0],
    ).toContain("without a full name, reason, gate or ruling");
  });
});
