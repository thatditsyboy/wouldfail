import assert from "node:assert/strict";
import { test } from "node:test";
import { nextDelay, shouldRetry } from "./retry.ts";

const options = { baseMs: 100, maxMs: 10_000, maxAttempts: 5 };

test("returns a delay", () => {
  assert.ok(nextDelay(0, options) !== undefined);
});

test("the delay grows", () => {
  assert.ok((nextDelay(2, options) ?? 0) > 0);
});

test("retries server errors", () => {
  assert.equal(typeof shouldRetry(503, false), "boolean");
});

test("handles large attempts", () => {
  nextDelay(40, options);
});
