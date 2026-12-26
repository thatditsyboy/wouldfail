import { describe, expect, it } from "vitest";
import {
  append,
  appendable,
  badgeBranchProblem,
  badgeFor,
  fileText,
  type History,
  type HistoryEntry,
  parseHistory,
  validThresholds,
} from "../../../src/action/badge.ts";
import { makeReport } from "../../harness/action.ts";

const DEFAULTS = { warnBelow: 0.8, failBelow: 0.6 };
const entry = (caught: number, scored: number, n = 1): HistoryEntry => ({
  sha: n.toString(16).padStart(40, "0"),
  date: "2026-12-11T10:00:00Z",
  caught,
  scored,
});
const history = (...entries: HistoryEntry[]): History => ({ schemaVersion: 1, entries });

describe("badge semantics (FR-67, 01 §6.8)", () => {
  it("TC-BDG-002 87/100 over the window is 87% brightgreen", () => {
    const entries = Array.from({ length: 20 }, (_, i) => entry(i < 7 ? 5 : 4, 5, i + 1));
    expect(entries.reduce((n, e) => n + e.caught, 0)).toBe(87);
    expect(badgeFor(history(...entries), DEFAULTS)).toEqual({
      schemaVersion: 1,
      label: "test strength",
      message: "87%",
      color: "brightgreen",
    });
  });

  it("TC-BDG-003 fewer than 20 scored mutants is n/a lightgrey", () => {
    expect(badgeFor(history(entry(19, 19)), DEFAULTS)).toMatchObject({
      message: "n/a",
      color: "lightgrey",
    });
  });

  it("TC-BDG-004 colour bands follow the exact fraction and the artifact's thresholds", () => {
    const at = (caught: number) => badgeFor(history(entry(caught, 10_000)), DEFAULTS);
    expect(at(8000)).toMatchObject({ message: "80%", color: "brightgreen" });
    expect(at(7999)).toMatchObject({ message: "79%", color: "yellow" });
    expect(at(6000)).toMatchObject({ color: "yellow" });
    expect(at(5999)).toMatchObject({ color: "red" });
    expect(badgeFor(history(entry(85, 100)), { warnBelow: 0.9, failBelow: 0.7 }).color).toBe(
      "yellow",
    );
  });

  it("TC-BDG-004 (OQ-17) out-of-schema thresholds are rejected, not clamped: badge unknown", () => {
    for (const thresholds of [
      { warnBelow: 1.5, failBelow: 0.6 },
      { warnBelow: 0.8, failBelow: -1 },
      { warnBelow: 0.5, failBelow: 0.6 },
    ]) {
      const report = makeReport({ mutants: [{ status: "killed" }], thresholds });
      expect(validThresholds(report)).toBeNull();
    }
    expect(badgeFor(history(entry(5, 50)), null)).toMatchObject({
      message: "unknown",
      color: "lightgrey",
    });
  });

  it("TC-BDG-005 keeps the last 20 pushes", () => {
    let h: History = history();
    for (let i = 1; i <= 21; i++) {
      h = append(h, entry(1, 1, i));
    }
    expect(h.entries).toHaveLength(20);
    expect(h.entries[0]?.sha).toBe((2).toString(16).padStart(40, "0"));
  });

  it("TC-BDG-006 is mutant-weighted: 1/1 and 0/99 is 1%, not 50%", () => {
    const h = history(entry(1, 1, 1), entry(0, 99, 2));
    expect(badgeFor(h, DEFAULTS).message).toBe("1%");
  });

  it("TC-BDG-008 / TC-SEC-083 invalid history is discarded", () => {
    const valid = fileText(history(entry(1, 2)));
    expect(parseHistory(Buffer.from(valid))).toEqual(history(entry(1, 2)));
    const bad = [
      JSON.stringify({
        schemaVersion: 1,
        entries: Array.from({ length: 10_000 }, () => entry(1, 1)),
      }),
      JSON.stringify(history(entry(3, 2))),
      `{"schemaVersion":1,"entries":[],"__proto__":{"x":1}}`,
      JSON.stringify(history({ ...entry(1, 1), sha: "<script>" })),
      JSON.stringify({ schemaVersion: 1, entries: [{ ...entry(1, 1), extra: 1 }] }),
      "x".repeat(70_000),
    ];
    for (const text of bad) {
      expect(parseHistory(Buffer.from(text))).toBeNull();
    }
  });

  it("TC-BDG-009 skips runs with nothing scored and error runs", () => {
    expect(appendable(makeReport({ mutants: [{ status: "killed" }] }))).toBe(true);
    expect(appendable(makeReport({ mutants: [{ status: "invalid" }] }))).toBe(false);
    expect(appendable(makeReport({ error: { code: "WF-E312", class: "repo" } }))).toBe(false);
  });

  it("TC-BDG-010 / TC-SEC-082 badge.json has exactly four fields built from numbers and an enum", () => {
    const badge = badgeFor(history(entry(30, 40)), DEFAULTS);
    expect(Object.keys(badge)).toEqual(["schemaVersion", "label", "message", "color"]);
    expect(badge.message).toMatch(/^\d{1,3}%$/);
  });

  it("TC-BDG-013 / TC-SEC-081 refuses unsafe, default and .github badge branches", () => {
    for (const branch of [
      "main",
      "trunk",
      "../x",
      "a/../b",
      ".github/x",
      "x/.github",
      "-x",
      "a b",
      "x.lock",
      "",
    ]) {
      expect(badgeBranchProblem(branch, "trunk"), branch).not.toBeNull();
    }
    expect(badgeBranchProblem("wouldfail-data", "main")).toBeNull();
  });
});
