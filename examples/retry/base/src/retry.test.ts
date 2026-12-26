import assert from "node:assert/strict";
import { test } from "node:test";
import { nextDelay } from "./retry.ts";

test("doubles the delay on each attempt", () => {
  assert.equal(nextDelay(0, 100), 100);
  assert.equal(nextDelay(3, 100), 800);
});
