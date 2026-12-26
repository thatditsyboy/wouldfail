import { describe, expect, it } from "vitest";
import { testSeedCap } from "../../../src/core/test-faults.ts";
import { MAX_SEED_FILES, SeedTooLarge, seedFiles } from "../../../src/sandbox/seed.ts";

describe("test hygiene: WOULDFAIL_TEST_SEED_CAP lowers the seed cap in test builds", () => {
  it("takes a positive integer and nothing else", () => {
    expect(testSeedCap({ WOULDFAIL_TEST_SEED_CAP: "200" })).toBe(200);
    expect(testSeedCap({})).toBeNull();
    for (const bad of ["", "0", "-5", "1e3", "12abc", " 200", "9999999999"]) {
      expect(testSeedCap({ WOULDFAIL_TEST_SEED_CAP: bad })).toBeNull();
    }
  });

  it("the cap it gives is the one seeding enforces (WF-E308's SeedTooLarge)", () => {
    const fs = { lstat: () => ({ kind: "file", size: 0 }) } as never;
    const files = Array.from({ length: 201 }, (_, i) => `f${i}`);
    const input = { fs, repo: "/r", dir: "/s", files, maxFiles: 200 };
    expect(() => seedFiles(input, new Map())).toThrow(SeedTooLarge);
    expect(MAX_SEED_FILES).toBe(200_000);
  });
});
