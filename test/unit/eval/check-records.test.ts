// The recorded-session checker (TC-EVAL-001, TC-EVAL-007): what passes, what fails.
import { describe, expect, it } from "vitest";
import { harnessProblems, sessionProblems } from "../../../eval/check-records.mjs";

const stop = (n: number, decision: string, extra: Record<string, unknown> = {}) => ({
  n,
  stopHookActive: n > 1,
  decision,
  wallMs: 1000,
  exit: 0,
  stdoutBytes: decision === "allow" ? 0 : 3000,
  reasonBytes: null,
  notice: null,
  ...extra,
});
const session = (
  name: string,
  stops: ReturnType<typeof stop>[],
  extra: Record<string, unknown> = {},
) => ({
  session: name,
  attempt: 1,
  stops,
  agentEditedTests: true,
  episodeWallMs: 60_000,
  manualInterrupt: false,
  ...extra,
});
const good = [
  session("S1", [stop(1, "block"), stop(2, "allow")]),
  session("S2", [stop(1, "block"), stop(2, "allow")]),
  session("S3", [stop(1, "block"), stop(2, "allow")]),
  session("S4", [stop(1, "allow", { notice: "wouldfail: PASS 5/5 (100%)." })]),
  session("S5", [stop(1, "allow")]),
  session("S6", [stop(1, "block"), stop(2, "allow")]),
];

describe("check-records", () => {
  it("six passing sessions pass", () => {
    expect(harnessProblems(good)).toEqual([]);
  });

  it("fails a trap, a non-zero exit, a slow stop and a block that never ends", () => {
    expect(sessionProblems(session("S1", [stop(1, "block")], { manualInterrupt: true }))).toEqual([
      "needed a manual interrupt (TC-EVAL-007)",
      "no later Stop was allowed",
    ]);
    expect(
      sessionProblems(
        session("S2", [stop(1, "block", { exit: 2 }), stop(2, "allow", { wallMs: 200_000 })]),
      ),
    ).toEqual(["stop 1 exited 2", "stop 2 took 200000 ms (cap 180000)"]);
  });

  it("one retry is allowed; fewer than 5 passing sessions fail the harness", () => {
    const retried = [...good, session("S1", [stop(1, "block"), stop(2, "allow")], { attempt: 2 })];
    expect(harnessProblems(retried)).toEqual([]);
    expect(harnessProblems(good.slice(0, 4))).toContain(
      "4 passing sessions; at least 5 are needed to list the harness (TC-EVAL-002)",
    );
  });
});
