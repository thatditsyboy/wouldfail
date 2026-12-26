/**
 * Test-only faults (TC-EXE-044, TC-CLN-002, TC-SCP-049 b/c): one writes to the user's tree, one
 * pauses a run mid-mutant, three make the Python helper crash, time out or answer `too-complex` on
 * a marked file; `throw` raises an internal error before the check (TC-CLI-008, TC-DEM-010). None
 * can turn a run into a pass: WF-E402, a wait, WF-E322, or exit 4. Read only in test
 * builds (§3.6.21, review m5); a release bundle gets `test-faults.release.ts` instead, so neither
 * the switch's names nor the marker are in the shipped code (review m-F3).
 */
import type { FsPort, ProcPort } from "./ports.ts";

export const TOUCH_USER_TREE = "touch-user-tree";
export const MID_MUTANT = "mid-mutant";

export type HelperFault = "helper-crash" | "helper-timeout" | "helper-too-complex";
export type TestFault = typeof TOUCH_USER_TREE | typeof MID_MUTANT | HelperFault;

const FAULTS: readonly TestFault[] = [
  TOUCH_USER_TREE,
  MID_MUTANT,
  "helper-crash",
  "helper-timeout",
  "helper-too-complex",
];

/** The fault named by the test-only environment variable, if this build honours it. */
export function testFaultOf(env: Readonly<Record<string, string | undefined>>): {
  fault?: TestFault;
} {
  const enabled = typeof __WOULDFAIL_TEST_FAULTS__ !== "undefined" && __WOULDFAIL_TEST_FAULTS__;
  const known = FAULTS.find((f) => f === env["WOULDFAIL_TEST_FAULT"]);
  return enabled && known !== undefined ? { fault: known } : {};
}

/** `throw` (TC-CLI-008, TC-DEM-010): the CLI raises an internal error before the check. */
export function throwFault(env: Readonly<Record<string, string | undefined>>): boolean {
  const enabled = typeof __WOULDFAIL_TEST_FAULTS__ !== "undefined" && __WOULDFAIL_TEST_FAULTS__;
  return enabled && env["WOULDFAIL_TEST_FAULT"] === "throw";
}

/**
 * `WOULDFAIL_TEST_SEED_CAP` (test builds only): a lower sandbox file cap, so a test can reach the
 * WF-E308 path with a few hundred files instead of 200,001 (test hygiene). Null otherwise.
 */
export function testSeedCap(env: Readonly<Record<string, string | undefined>>): number | null {
  const enabled = typeof __WOULDFAIL_TEST_FAULTS__ !== "undefined" && __WOULDFAIL_TEST_FAULTS__;
  const value = env["WOULDFAIL_TEST_SEED_CAP"];
  return enabled && value !== undefined && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : null;
}

/**
 * `WOULDFAIL_TEST_FAULT=scope-drop-sources` (test builds only, TC-SCR-031): classification
 * "forgets" every source file, so a test can show the R-WD8 backstop refuses the pass on its own.
 * `scope-no-moves` switches off only the R-WD8 move rules (the watchdog's "classification off").
 */
export function scopeSkipsMoves(env: Readonly<Record<string, string | undefined>>): boolean {
  const enabled = typeof __WOULDFAIL_TEST_FAULTS__ !== "undefined" && __WOULDFAIL_TEST_FAULTS__;
  return enabled && env["WOULDFAIL_TEST_FAULT"] === "scope-no-moves";
}

export function scopeDropsSources(env: Readonly<Record<string, string | undefined>>): boolean {
  const enabled = typeof __WOULDFAIL_TEST_FAULTS__ !== "undefined" && __WOULDFAIL_TEST_FAULTS__;
  return enabled && env["WOULDFAIL_TEST_FAULT"] === "scope-drop-sources";
}

/** True only in test builds (vitest, and bundles built with `testFaults`): review m5. */
declare const __WOULDFAIL_TEST_FAULTS__: boolean;

export function helperFaultOf(fault: TestFault | null | undefined): HelperFault | null {
  return fault === "helper-crash" || fault === "helper-timeout" || fault === "helper-too-complex"
    ? fault
    : null;
}

/** A `mutants` request for a file holding this text fails as the fault says (test builds). */
export const HELPER_FAULT_MARKER = "WOULDFAIL_TEST_HELPER_FAULT";

/**
 * Wraps the helper's process port so a `mutants` request for a file that holds
 * `HELPER_FAULT_MARKER` ends as a crash, a timeout, or the helper's own `too-complex` answer.
 * Only a test build passes a fault here, and every outcome is cannot-measure (WF-E322).
 */
export function faultyHelperPort(proc: ProcPort, fs: FsPort, fault: HelperFault): ProcPort {
  return {
    run(file, args, options) {
      let path: unknown = null;
      try {
        const request = JSON.parse(String(options.input ?? "null")) as Record<
          string,
          unknown
        > | null;
        path = request?.["command"] === "mutants" ? request["path"] : null;
      } catch {
        path = null;
      }
      const bytes = typeof path === "string" ? fs.readFile(path) : null;
      if (bytes === null || !bytes.includes(HELPER_FAULT_MARKER)) {
        return proc.run(file, args, options);
      }
      const empty = Buffer.alloc(0);
      if (fault === "helper-crash") {
        return {
          status: null,
          signal: "SIGSEGV",
          stdout: empty,
          stderr: empty,
          spawnError: null,
          durationMs: 0,
        };
      }
      if (fault === "helper-timeout") {
        return {
          status: null,
          signal: "SIGTERM",
          stdout: empty,
          stderr: empty,
          spawnError: "spawnSync ETIMEDOUT",
          durationMs: 0,
        };
      }
      const real = proc.run(file, args, options);
      const answer = JSON.parse(real.stdout.toString("utf8")) as Record<string, unknown>;
      const skipped = { ...answer, skipped: "too-complex", detail: "test fault", mutants: [] };
      return { ...real, stdout: Buffer.from(JSON.stringify(skipped)) };
    },
  };
}

/**
 * TC-CLN-002's test-only fault (`mid-mutant`): the mutated file is in the sandbox and nothing runs
 * until a signal or the deadline ends the run.
 */
export function pauseMidMutant(signal: AbortSignal): Promise<void> {
  process.stderr.write("wouldfail: test fault: paused mid-mutant\n");
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    // A pending promise alone does not keep Node alive: hold the loop until the run stops.
    const hold = setInterval(() => undefined, 1000);
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(hold);
        resolve();
      },
      { once: true },
    );
  });
}
