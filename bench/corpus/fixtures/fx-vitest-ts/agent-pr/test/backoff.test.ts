import { describe, expect, it } from "vitest";
import { nextDelay } from "../src/backoff";

const opts = { baseMs: 100, maxMs: 1000, maxAttempts: 5 };

describe("nextDelay", () => {
  it("starts at the base delay", () => {
    expect(nextDelay(0, opts)).toBe(100);
  });

  it("doubles on each attempt", () => {
    expect(nextDelay(1, opts)).toBe(200);
    expect(nextDelay(2, opts)).toBe(400);
  });

  it("caps at maxMs", () => {
    expect(nextDelay(4, opts)).toBe(1000);
  });

  it("allows the last attempt", () => {
    expect(nextDelay(4, { ...opts, maxMs: 100000 })).toBe(1600);
  });

  it("gives up once attempts are exhausted", () => {
    expect(nextDelay(5, opts)).toBeNull();
    expect(nextDelay(6, opts)).toBeNull();
  });
});
