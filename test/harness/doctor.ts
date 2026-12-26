/**
 * `wf doctor` on a fixture with changed source and no test runner: since TC-DOC-002 it prints
 * `runner: none found: WF-E303`, the FR-103 error, and exits 3, after the whole scope report. Tests
 * that use doctor to exercise scope, range or config handling assert this instead of exit 0, so
 * they still prove doctor ran to its end.
 */
import { expect } from "vitest";

export function expectNoRunner(result: {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}): void {
  expect(result.code, result.stderr).toBe(3);
  expect(result.stdout).toMatch(/^runner: none found(?: \([^)]*\))?: WF-E303$/m);
  expect(result.stderr).toContain("WF-E303: no test runner found");
}
