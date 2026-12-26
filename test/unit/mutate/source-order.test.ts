// The source order behind fingerprint occurrence counting (FR-13): span start, then operator
// priority, then replacement text, so equal candidates always number the same way (Q5 floor).
import { describe, expect, it } from "vitest";
import type { Candidate } from "../../../src/core/mutant-types.ts";
import { sourceOrder } from "../../../src/mutate/fingerprint.ts";

const candidate = (over: Partial<Candidate>): Candidate => ({
  operator: "boundary",
  start: 10,
  end: 11,
  replacement: "<=",
  function: "f",
  anchorText: "a < b",
  anchor: { line: 1, endLine: 1 },
  equivalent: null,
  ...over,
});

describe("sourceOrder", () => {
  it("orders by start, then operator priority, then replacement", () => {
    expect(sourceOrder(candidate({ start: 1 }), candidate({ start: 2 }))).toBeLessThan(0);
    expect(
      sourceOrder(candidate({ operator: "boundary" }), candidate({ operator: "delete" })),
    ).toBeLessThan(0);
    expect(
      sourceOrder(candidate({ operator: "delete" }), candidate({ operator: "boundary" })),
    ).toBeGreaterThan(0);
    expect(
      sourceOrder(candidate({ replacement: "<" }), candidate({ replacement: "<=" })),
    ).toBeLessThan(0);
    expect(
      sourceOrder(candidate({ replacement: "<=" }), candidate({ replacement: "<" })),
    ).toBeGreaterThan(0);
    expect(sourceOrder(candidate({}), candidate({}))).toBe(0);
  });
});
