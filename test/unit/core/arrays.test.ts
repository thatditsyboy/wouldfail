import { describe, expect, it } from "vitest";
import { appendAll } from "../../../src/core/arrays.ts";

describe("appendAll", () => {
  it("appends in order and returns the target", () => {
    const target = [1];
    expect(appendAll(target, [2, 3])).toBe(target);
    expect(target).toEqual([1, 2, 3]);
    expect(appendAll(target, new Set([4]))).toEqual([1, 2, 3, 4]);
  });

  it("takes more items than a spread call allows", () => {
    const items = Array.from({ length: 500_000 }, (_, i) => i);
    expect(() => [].push(...(items as never[]))).toThrow(RangeError);
    expect(appendAll([] as number[], items).length).toBe(500_000);
  });
});
