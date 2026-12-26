/**
 * A PATH holding only git and node, plus `python3` when given: no other interpreter, so a test
 * can run wouldfail where no Python 3.10+ can be found (WF-E326).
 */
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function whichOf(name: string): string {
  for (const dir of (process.env["PATH"] ?? "").split(":")) {
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // not here
    }
  }
  throw new Error(`${name} is not on PATH`);
}

/** The directory to use as PATH; `cleanups` gets its removal. */
export function barePath(python: string | null, cleanups: Array<() => void>): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-e326-bin-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, target] of [
    ["git", whichOf("git")],
    ["node", process.execPath],
    ...(python === null ? [] : [["python3", python]]),
  ] as const) {
    symlinkSync(target, join(dir, name));
  }
  return dir;
}
