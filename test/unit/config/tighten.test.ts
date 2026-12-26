import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../../src/config/policy.ts";
import { compareStrictness, tightenOnly } from "../../../src/config/tighten.ts";

const reader = (text: string | null) => ({
  label: "base:",
  read: (name: string) =>
    name === "wouldfail.config.json" && text !== null ? Buffer.from(text) : null,
  exists: (name: string) => name === "wouldfail.config.json" && text !== null,
});

const base = (text: string | null) =>
  resolveConfig({
    context: "action",
    worktree: reader(null),
    base: reader(text),
    explicit: null,
    flags: new Map(),
    noStrictBaseline: false,
  }).values;

describe("Action inputs only tighten the base-ref policy (R-PM9, N-PM-32)", () => {
  it("ranks every comparable key", () => {
    expect(compareStrictness("mode", "gate", "observe")).toBe(1);
    expect(compareStrictness("failOn", "fail", "warn")).toBe(-1);
    expect(compareStrictness("thresholds.failBelow", 0.7, 0.6)).toBe(1);
    expect(compareStrictness("thresholds.minMutants", 10, 5)).toBe(-1);
    expect(compareStrictness("maxMutants", 20, 50)).toBe(-1);
    expect(compareStrictness("budget", 600, 300)).toBe(1);
    expect(compareStrictness("budget", 300, 300)).toBe(0);
    expect(compareStrictness("runner", "jest", "auto")).toBeNull();
  });

  it("drops each loosening input and keeps the tightening ones", () => {
    const values = base('{ "mode": "gate" }');
    const { accepted, loosened } = tightenOnly(
      values,
      new Map<string, string | number>([
        ["mode", "observe"],
        ["thresholds.failBelow", 0],
        ["thresholds.minMutants", 10],
        ["thresholds.warnBelow", 0.5],
        ["budget", 900],
      ]),
    );
    expect([...accepted.keys()]).toEqual(["budget"]);
    expect(loosened.map((l) => l.path)).toEqual([
      "mode",
      "thresholds.failBelow",
      "thresholds.minMutants",
      "thresholds.warnBelow",
    ]);
  });

  it("TC-ACT-040 gate-mode precedence: input if it tightens, else base config, else observe", () => {
    const cases: Array<[string | null, string | null, string]> = [
      [null, null, "observe"],
      [null, "gate", "gate"],
      [null, "observe", "observe"],
      ['{"mode":"gate"}', null, "gate"],
      ['{"mode":"gate"}', "observe", "gate"],
      ['{"mode":"observe"}', "gate", "gate"],
    ];
    for (const [config, input, expected] of cases) {
      const values = base(config);
      const layer = new Map(input === null ? [] : [["mode", input]]);
      const { accepted } = tightenOnly(values, layer);
      expect(accepted.get("mode") ?? values.get("mode"), `${config} ${input}`).toBe(expected);
    }
  });

  it("policy resolution in action context never applies a looser flag (backstop)", () => {
    const resolved = resolveConfig({
      context: "action",
      worktree: reader(null),
      base: reader('{ "mode": "gate", "thresholds": { "failBelow": 70 } }'),
      explicit: null,
      flags: new Map<string, string | number>([
        ["mode", "observe"],
        ["thresholds.failBelow", 0.1],
        ["budget", 600],
      ]),
      noStrictBaseline: false,
    });
    expect(resolved.values.get("mode")).toBe("gate");
    expect(resolved.values.get("thresholds.failBelow")).toBe(0.7);
    expect(resolved.values.get("budget")).toBe(600);
  });
});
