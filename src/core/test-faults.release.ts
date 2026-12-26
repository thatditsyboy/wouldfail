/**
 * The release build's stand-in for `test-faults.ts` (review m-F3): no fault is ever read, and the
 * fault names and the helper marker are not in the bundle. Same exports and types.
 */
import type { ProcPort } from "./ports.ts";
import type { HelperFault, TestFault } from "./test-faults.ts";

export type { HelperFault, TestFault } from "./test-faults.ts";

/** Never equal to a fault: no fault is ever set in a release build. */
export const TOUCH_USER_TREE = "" as "touch-user-tree";
export const MID_MUTANT = "" as "mid-mutant";
export const HELPER_FAULT_MARKER = "";

export function testFaultOf(_env: Readonly<Record<string, string | undefined>>): {
  fault?: TestFault;
} {
  return {};
}

export function throwFault(_env: Readonly<Record<string, string | undefined>>): boolean {
  return false;
}

export function testSeedCap(_env: Readonly<Record<string, string | undefined>>): number | null {
  return null;
}

export function scopeSkipsMoves(_env: Readonly<Record<string, string | undefined>>): boolean {
  return false;
}

export function scopeDropsSources(_env: Readonly<Record<string, string | undefined>>): boolean {
  return false;
}

export function helperFaultOf(_fault: TestFault | null | undefined): HelperFault | null {
  return null;
}

export function faultyHelperPort(proc: ProcPort, _fs: unknown, _fault: unknown): ProcPort {
  return proc;
}

export function pauseMidMutant(_signal: AbortSignal): Promise<void> {
  return Promise.resolve();
}
