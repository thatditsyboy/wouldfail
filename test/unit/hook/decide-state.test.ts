/**
 * The loop policy and the state file: episodes, rounds and the cap (03 §1.3, FR-73, TC-HK-013,
 * TC-HK-014, TC-HK-015, TC-HK-017, TC-HK-018, TC-SEC-062), repo-caused errors block once
 * (PLAN §4.2, R11, R12), and the state file keeps only what 03 §1.1 lists (TC-HK-022, R-PM5).
 */
import { describe, expect, it } from "vitest";
import { applyOutcome, enterStop, isRepeatAllow } from "../../../src/hook/decide.ts";
import {
  emptyState,
  entryOf,
  newEntry,
  type Outcome,
  PRUNE_AFTER_MS,
  parseState,
  type SessionEntry,
  serializeState,
} from "../../../src/hook/state.ts";

const FP1 = "1".repeat(64);
const FP2 = "2".repeat(64);
const fresh = newEntry("0.0.0", 1000);

const block: Outcome = {
  kind: "block",
  reason: "## wouldfail: FAIL",
  summary: "wouldfail: FAIL 1/4 (25%)",
  details: ["3 changed lines with a break no test caught: src/a.ts:2.", "Report: x"],
  code: null,
  reportSha: "a".repeat(64),
};
const repoError: Outcome = { ...block, kind: "repo-error", code: "WF-E314", summary: "flaky" };
const pass: Outcome = {
  ...block,
  kind: "pass",
  reason: null,
  summary: "wouldfail: PASS 4/4 (100%)",
  details: [],
};

function play(outcomes: Outcome[], maxRounds: number, fps = outcomes.map(() => FP1)) {
  let entry: SessionEntry | null = null;
  const actions: string[] = [];
  outcomes.forEach((outcome, i) => {
    const fp = fps[i] ?? FP1;
    const current = enterStop(entry, fresh, fp, i > 0 && actions[i - 1] === "block");
    const applied = applyOutcome({
      entry: current,
      fingerprint: fp,
      outcome,
      maxRounds,
      now: i,
      extra: [],
    });
    actions.push(applied.decision.action);
    entry = applied.entry;
  });
  return actions;
}

describe("rounds and episodes", () => {
  it("blocks at most maxRounds times per episode, then allows with the remaining findings", () => {
    expect(play([block, block, block, block, block], 1)).toEqual([
      "block",
      "allow",
      "allow",
      "allow",
      "allow",
    ]);
    expect(play([block, block, block, block, block], 2)).toEqual([
      "block",
      "block",
      "allow",
      "allow",
      "allow",
    ]);
    // TC-HK-015 / TC-SEC-062: anything above 3 behaves as 3.
    expect(play([block, block, block, block, block], 99)).toEqual([
      "block",
      "block",
      "block",
      "allow",
      "allow",
    ]);
  });

  it("the cap allow names the remaining survivors (TC-HK-013)", () => {
    const first = applyOutcome({
      entry: fresh,
      fingerprint: FP1,
      outcome: block,
      maxRounds: 1,
      now: 1,
      extra: [],
    });
    const second = applyOutcome({
      entry: enterStop(first.entry, fresh, FP1, true),
      fingerprint: FP1,
      outcome: block,
      maxRounds: 1,
      now: 2,
      extra: ["wouldfail: notice WF-W207: reduced trust"],
    });
    expect(second.decision).toEqual({
      action: "allow",
      notices: [
        "wouldfail: FAIL 1/4 (25%) after 1 send-back.",
        "3 changed lines with a break no test caught: src/a.ts:2.",
        "Report: x",
        "wouldfail: notice WF-W207: reduced trust",
      ],
    });
  });

  it("a new change after an allowed stop starts a new episode (TC-HK-014)", () => {
    expect(play([block, block, block], 1, [FP1, FP1, FP2])).toEqual(["block", "allow", "block"]);
  });

  it("a continuation with no state counts as a used round (TC-HK-017, SEC-56)", () => {
    const entry = enterStop(null, fresh, FP1, true);
    expect(entry.roundsBlocked).toBe(1);
    const applied = applyOutcome({
      entry,
      fingerprint: FP1,
      outcome: block,
      maxRounds: 1,
      now: 1,
      extra: [],
    });
    expect(applied.decision.action).toBe("allow");
    const two = applyOutcome({
      entry,
      fingerprint: FP1,
      outcome: block,
      maxRounds: 2,
      now: 1,
      extra: [],
    });
    expect(two.decision.action).toBe("block");
  });

  it("a repo-caused error blocks once per episode and counts toward maxRounds (R11, R12)", () => {
    expect(play([repoError, repoError, repoError], 3)).toEqual(["block", "allow", "allow"]);
    expect(play([repoError, block, block], 2)).toEqual(["block", "block", "allow"]);
  });

  it("a pass allows with its summary; a repeat of an allowed fingerprint is a silent repeat", () => {
    const applied = applyOutcome({
      entry: fresh,
      fingerprint: FP1,
      outcome: pass,
      maxRounds: 1,
      now: 1,
      extra: [],
    });
    expect(applied.decision).toEqual({ action: "allow", notices: ["wouldfail: PASS 4/4 (100%)."] });
    expect(isRepeatAllow(applied.entry, FP1)).toBe(true);
    expect(isRepeatAllow(applied.entry, FP2)).toBe(false);
  });
});

describe("hook-state.json (TC-HK-022, R-PM5)", () => {
  const entry: SessionEntry = {
    ...fresh,
    lastFingerprint: FP1,
    outcome: block,
    claims: [{ id: "m4", reason: "the clamp makes both branches equal" }],
    running: { fingerprint: FP1, pid: 42, startedAt: 5 },
  };

  it("round-trips, keyed harness:session_id, with no transcript, prompt, email or model field", () => {
    const text = serializeState({ ...emptyState(), sessions: { "claude:abc": entry } }, 2000);
    expect(parseState(Buffer.from(text)).sessions["claude:abc"]).toEqual(entry);
    for (const word of ["transcript", "prompt", "email", "model", "/Users/", "/home/"]) {
      expect(text).not.toContain(word);
    }
  });

  it("prunes entries older than 14 days", () => {
    const old = { ...entry, updatedAt: 0 };
    const text = serializeState(
      { ...emptyState(), sessions: { "claude:a": old, "claude:b": entry } },
      PRUNE_AFTER_MS + 2,
    );
    expect(Object.keys(parseState(Buffer.from(text)).sessions)).toEqual(["claude:b"]);
  });

  it("drops a corrupt or forged entry; an unusable file reads as no state", () => {
    expect(entryOf({ ...entry, roundsBlocked: -1 })).toBeUndefined();
    expect(entryOf({ ...entry, lastFingerprint: "short" })).toBeUndefined();
    expect(entryOf({ ...entry, outcome: { ...block, kind: "allow-forever" } })).toBeUndefined();
    const bad = JSON.stringify({
      version: 1,
      sessions: { "claude:a": { lastAllowed: "yes" }, "../x": entry },
    });
    expect(parseState(Buffer.from(bad)).sessions).toEqual({});
    for (const text of ["{", "[]", '{"version":2,"sessions":{}}']) {
      expect(parseState(Buffer.from(text))).toEqual(emptyState());
    }
    expect(parseState(null)).toEqual(emptyState());
  });
});

describe("Notices on cached hook answers (ruling 2026-12-24)", () => {
  const W212 = "wouldfail: notice WF-W212: the tests ran with your real HOME";
  const W213 = "wouldfail: notice WF-W213: some installed files could not be checked";
  const W214 = "wouldfail: notice WF-W214: an installed package changed while tests ran";
  const W207 = "wouldfail: notice WF-W207: the hook base fell back to the local default branch";

  it("a block answered from the cache repeats every notice of the original check, once each", () => {
    const first = applyOutcome({
      entry: enterStop(null, fresh, FP1, false),
      fingerprint: FP1,
      outcome: block,
      maxRounds: 2,
      now: 1,
      extra: [W213, W214],
    });
    expect(first.decision).toMatchObject({ action: "block", notices: [W213, W214] });
    // The next Stop on the same tree runs no engine: only this Stop's own notice is live.
    const second = applyOutcome({
      entry: enterStop(first.entry, fresh, FP1, true),
      fingerprint: FP1,
      outcome: first.entry.outcome as Outcome,
      maxRounds: 2,
      now: 2,
      extra: [W207, W214],
    });
    expect(second.decision).toEqual({
      action: "block",
      reason: block.reason,
      notices: [W213, W214, W207],
    });
  });

  it("an allow answered from the cache repeats them too, and they survive the state file", () => {
    const first = applyOutcome({
      entry: enterStop(null, fresh, FP1, false),
      fingerprint: FP1,
      outcome: pass,
      maxRounds: 1,
      now: 1,
      extra: [W213, W214],
    });
    const text = serializeState({ ...emptyState(), sessions: { "claude:n": first.entry } }, 5);
    const reread = parseState(Buffer.from(text)).sessions["claude:n"] as SessionEntry;
    expect(reread.outcome?.notices).toEqual([W213, W214]);
    const second = applyOutcome({
      entry: enterStop(reread, fresh, FP1, false),
      fingerprint: FP1,
      outcome: reread.outcome as Outcome,
      maxRounds: 1,
      now: 2,
      extra: [],
    });
    expect(second.decision.notices).toEqual(expect.arrayContaining([W213, W214]));
  });

  it("PE-24: WF-W212 shows once per session, with the first answer; a new session shows it again", () => {
    const first = applyOutcome({
      entry: enterStop(null, fresh, FP1, false),
      fingerprint: FP1,
      outcome: pass,
      maxRounds: 1,
      now: 1,
      extra: [W212, W213],
    });
    expect(first.decision.notices).toEqual(expect.arrayContaining([W212, W213]));
    // Kept in the stored outcome (the report JSON carries it), and across the state file.
    const text = serializeState({ ...emptyState(), sessions: { "claude:h": first.entry } }, 5);
    const reread = parseState(Buffer.from(text)).sessions["claude:h"] as SessionEntry;
    expect(reread.homeNoticed).toBe(true);
    expect(reread.outcome?.notices).toContain(W212);
    // Cached, on the same tree: W213 repeats, W212 does not.
    const cached = applyOutcome({
      entry: enterStop(reread, fresh, FP1, false),
      fingerprint: FP1,
      outcome: reread.outcome as Outcome,
      maxRounds: 1,
      now: 2,
      extra: [],
    });
    expect(cached.decision.notices).toContain(W213);
    expect(cached.decision.notices.join("\n")).not.toMatch(/WF-W212/);
    // A fresh measurement in the same session (a new episode) does not repeat it either.
    const fresher = applyOutcome({
      entry: enterStop(cached.entry, fresh, FP2, false),
      fingerprint: FP2,
      outcome: pass,
      maxRounds: 1,
      now: 3,
      extra: [W212],
    });
    expect(fresher.decision.notices.join("\n")).not.toMatch(/WF-W212/);
    // A new session shows it again.
    const other = applyOutcome({
      entry: enterStop(null, fresh, FP1, false),
      fingerprint: FP1,
      outcome: pass,
      maxRounds: 1,
      now: 4,
      extra: [W212],
    });
    expect(other.decision.notices).toContain(W212);
  });

  it("state written before notices were stored still reads", () => {
    const old = { ...fresh, lastFingerprint: FP1, outcome: block };
    const text = serializeState({ ...emptyState(), sessions: { "claude:o": old } }, 5);
    expect(parseState(Buffer.from(text)).sessions["claude:o"]?.outcome).toEqual(block);
  });
});
