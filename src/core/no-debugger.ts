/**
 * P8-W7 (Phase 8 delta NB1): no debugger entry into a wouldfail process. Node opens its inspector
 * when a process gets SIGUSR1 unless a JS listener exists, so a test that finds its wouldfail
 * ancestor with `ps` could signal it and run code there. `bin/wouldfail.cjs` does both steps
 * below before anything else (it cannot import TypeScript); the bundle entries repeat them so an
 * entry started without the bin is covered too.
 */
import inspector from "node:inspector";

/** Keeps Node from opening its inspector on SIGUSR1. Safe to call more than once. */
export function ignoreSigusr1(): void {
  if (process.listenerCount("SIGUSR1") === 0) {
    process.on("SIGUSR1", () => {});
  }
}

const INSPECTOR_FLAG = /^--(inspect|debug)/;

/**
 * The debugger flag this process runs with (`--inspect*`/`--debug*` in its command line or
 * NODE_OPTIONS), "an open inspector" when one listens without a flag, or null.
 */
export function debuggerFlag(
  execArgv: readonly string[] = process.execArgv,
  nodeOptions: string | undefined = process.env["NODE_OPTIONS"],
  url: string | undefined = inspector.url(),
): string | null {
  for (const word of [...execArgv, ...(nodeOptions ?? "").split(/\s+/)]) {
    if (INSPECTOR_FLAG.test(word)) {
      return word.split("=")[0] ?? word;
    }
  }
  return url === undefined ? null : "an open inspector";
}
