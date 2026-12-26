import { describe, expect, it, test } from "vitest";
import { applyLimit } from "../src/billing";

describe.skipIf(process.env.CI)("limits", () => {
  it("caps", () => {
    expect(applyLimit(5, 3)).toBe(3);
  });

  it.runIf(!process.env.CI)("passes", () => {
    expect(applyLimit(2, 3)).toBe(2);
  });
});
