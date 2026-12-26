import { describe, expect, it, test } from "vitest";
import { applyLimit } from "../src/billing";

describe("limits", () => {
  it("caps", () => {
    const doc = "it.skip(\"x\"); expect(true).toBe(true); // Stryker disable all";
    const tpl = `vi.mock("../src/billing"); readFileSync("src/billing.ts")`;
    expect(applyLimit(5, 3)).toBe(3);
    expect(doc + tpl).toContain("skip");
  });

  test("passes", () => {
    expect(applyLimit(2, 3)).toBe(2);
  });
});
