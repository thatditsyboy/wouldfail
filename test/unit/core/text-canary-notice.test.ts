// WF-W220 (PE-53, TC-EXE-067): breaks ran but no text canary could be placed anywhere in the
// change. One notice naming the files, never a failure; silent when any text canary ran, when
// nothing ran, or when the run ended in an error.
import { describe, expect, it } from "vitest";
import { textCanaryNotices } from "../../../src/core/check.ts";
import { silentLogger } from "../../../src/core/log.ts";

function stage(textCanaries: number | undefined, statuses: string[], error: unknown = null) {
  const files = ["src/b.ts", "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
  return {
    change: {
      plan: { mutants: statuses.map((_, i) => ({ id: `m${i}`, file: files[i % files.length] })) },
    },
    summary: {
      error,
      textCanaries,
      mutants: new Map(statuses.map((status, i) => [`m${i}`, { status }])),
    },
  } as never;
}

describe("WF-W220", () => {
  it("names the files with breaks when no text canary was placed", () => {
    const notices = textCanaryNotices(stage(0, ["killed", "survived", "timeout"]), silentLogger());
    expect(notices).toHaveLength(1);
    expect(notices[0]?.code).toBe("WF-W220");
    expect(notices[0]?.message).toMatch(
      /^no text canary could be placed for this change \(src\/a\.ts, src\/b\.ts\); tests that compare its source text line by line are checked by rule T11 alone$/,
    );
  });

  it("caps the file list at three", () => {
    const notices = textCanaryNotices(
      stage(0, ["killed", "killed", "killed", "killed", "killed"]),
      silentLogger(),
    );
    expect(notices[0]?.message).toContain("(src/a.ts, src/b.ts, src/c.ts and 1 more)");
  });

  it.each([
    ["a text canary ran", stage(1, ["killed"])],
    ["no break ran", stage(0, ["uncovered", "not-run"])],
    ["the run ended in an error", stage(0, ["killed"], { code: "WF-E312" })],
    ["the count is unknown", stage(undefined, ["killed"])],
  ])("silent when %s", (_why, s) => {
    expect(textCanaryNotices(s, silentLogger())).toEqual([]);
  });
});
