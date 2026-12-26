// Threshold parsing and the settings a report reads (TC-SCR-012, TC-SCR-026 config part).
import { describe, expect, it } from "vitest";
import { flagLayer } from "../../../src/config/flags.ts";
import { validateConfig } from "../../../src/config/validate.ts";
import { WouldfailError } from "../../../src/core/errors.ts";
import { reportSettings } from "../../../src/score/settings.ts";

function errorOf(fn: () => unknown): WouldfailError {
  try {
    fn();
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a WouldfailError");
}

describe("TC-SCR-012 threshold parsing and validation", () => {
  it.each([
    ["80", 0.8],
    ["0.8", 0.8],
    ["1", 1],
    ["100", 1],
    ["0", 0],
  ] as const)("--warn-below %s is %s, as a flag and in config", (text, fraction) => {
    expect(flagLayer({ "warn-below": text }).get("thresholds.warnBelow")).toBe(fraction);
    const layer = validateConfig(
      { thresholds: { warnBelow: Number(text) } },
      "wouldfail.config.json",
    );
    expect(layer.layer.get("thresholds.warnBelow")).toBe(fraction);
  });

  it.each(["101", "-1"])("%s is WF-E204 naming the key", (text) => {
    const error = errorOf(() =>
      validateConfig({ thresholds: { warnBelow: Number(text) } }, "wouldfail.config.json"),
    );
    expect(error.code).toBe("WF-E204");
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain("thresholds.warnBelow");
  });
});

describe("TC-SCR-026 thresholds.fileFloor values", () => {
  it.each([
    ["error", "WF-E204"],
    [1, "WF-E204"],
  ] as const)("%s is rejected with %s naming thresholds.fileFloor", (value, code) => {
    const error = errorOf(() =>
      validateConfig({ thresholds: { fileFloor: value } }, "wouldfail.config.json"),
    );
    expect(error.code).toBe(code);
    expect(error.message).toContain("thresholds.fileFloor");
  });
});

describe("reportSettings", () => {
  it("reads the config defaults, and hook mode's own caps", () => {
    const values = new Map<string, string | number | boolean | null | readonly string[]>([
      ["mode", "observe"],
      ["failOn", "warn"],
      ["thresholds.warnBelow", 0.9],
      ["thresholds.failBelow", 0.5],
      ["thresholds.minMutants", 3],
      ["thresholds.fileFloor", "fail"],
      ["maxMutants", 40],
      ["maxMutantsPerLine", 1],
      ["budget", 200],
      ["hook.maxMutants", 10],
      ["hook.budget", 60],
    ]);
    expect(reportSettings(values, "cli")).toEqual({
      mode: "observe",
      failOn: "warn",
      failOnUnmeasured: false,
      thresholds: { warnBelow: 0.9, failBelow: 0.5, minMutants: 3, fileFloor: "fail" },
      caps: { maxMutants: 40, maxMutantsPerLine: 1, budgetSec: 200 },
    });
    expect(reportSettings(values, "hook").caps).toEqual({
      maxMutants: 10,
      maxMutantsPerLine: 1,
      budgetSec: 60,
    });
    expect(reportSettings(new Map(), "action")).toMatchObject({
      mode: "observe",
      failOn: "fail",
      thresholds: { warnBelow: 0.8, failBelow: 0.6, minMutants: 5, fileFloor: "warn" },
      caps: { maxMutants: 50, budgetSec: 300 },
    });
    expect(reportSettings(new Map(), "cli").mode).toBe("gate");
  });
});
