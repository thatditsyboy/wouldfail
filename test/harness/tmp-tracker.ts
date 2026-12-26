/**
 * Test hygiene (vitest setup file). Every `wf-*` directory a test file creates with `mkdtemp`
 * (`wf-fixture-`, `wf-hook-bin-`, `wf-pysig-`, ...) is removed when the file finishes, whether its
 * tests passed or failed, so a run leaves nothing in $TMPDIR. With WOULDFAIL_TEST_KEEP_TMP=1, the
 * directories of a file with a failure are kept and listed on stderr, for debugging.
 *
 * Tests keep their own cleanup; this is the backstop for the ones that forget, that fail before
 * their cleanup, or that make a directory at module scope.
 */
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { afterAll, beforeEach } from "vitest";

const created = new Set<string>();
let failed = false;

function track(dir: string | Buffer): void {
  const path = String(dir);
  if (basename(path).startsWith("wf-")) {
    created.add(path);
  }
}

// The CommonJS `fs` object is the writable one; `syncBuiltinESMExports` copies it to the ESM side.
const cjs = createRequire(import.meta.url)("node:fs") as {
  -readonly [K in keyof typeof fs]: (typeof fs)[K];
};
const realSync = fs.mkdtempSync;
const realPromise = fs.promises.mkdtemp;
const realCallback = fs.mkdtemp;

cjs.mkdtempSync = ((prefix: string, options?: never) => {
  const dir = realSync(prefix, options);
  track(dir);
  return dir;
}) as typeof fs.mkdtempSync;

cjs.promises.mkdtemp = (async (prefix: string, options?: never) => {
  const dir = await realPromise(prefix, options);
  track(dir);
  return dir;
}) as typeof fs.promises.mkdtemp;

cjs.mkdtemp = ((prefix: string, ...rest: unknown[]) => {
  const callback = rest.pop() as (error: Error | null, dir: string) => void;
  return realCallback(prefix, ...(rest as []), (error: Error | null, dir: string) => {
    if (error === null) {
      track(dir);
    }
    callback(error, dir);
  });
}) as typeof fs.mkdtemp;

// Named imports of `node:fs` and `node:fs/promises` see the wrappers too.
syncBuiltinESMExports();

/** Gives the owner write access everywhere below `path`, so a test's read-only dir can go. */
function makeWritable(path: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(path);
  } catch {
    return;
  }
  if (!stat.isDirectory()) {
    return;
  }
  try {
    fs.chmodSync(path, 0o700);
    for (const name of fs.readdirSync(path)) {
      makeWritable(join(path, name));
    }
  } catch {
    // Best effort: the rmSync below reports nothing either way.
  }
}

function remove(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    makeWritable(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Left for the next run's stale sweep; never fail a test over it.
    }
  }
}

beforeEach(({ onTestFailed }) => {
  onTestFailed(() => {
    failed = true;
  });
});

// biome-ignore lint/correctness/noEmptyPattern: vitest wants the first argument destructured; the suite is the second.
afterAll(({}, suite) => {
  const result = (suite as { result?: { state?: string; errors?: unknown[] } }).result;
  const anyFailed = failed || result?.state === "fail" || (result?.errors?.length ?? 0) > 0;
  const dirs = [...created].filter((dir) => fs.existsSync(dir));
  created.clear();
  if (anyFailed && process.env["WOULDFAIL_TEST_KEEP_TMP"] === "1") {
    if (dirs.length > 0) {
      process.stderr.write(`kept temp dirs (WOULDFAIL_TEST_KEEP_TMP=1):\n  ${dirs.join("\n  ")}\n`);
    }
    return;
  }
  for (const dir of dirs) {
    remove(dir);
  }
});
