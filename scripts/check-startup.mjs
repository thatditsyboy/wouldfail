// Quality gate Q9 (startup part), through the real bin preamble and bundle. P6-R20: in CI it gates
// wouldfail's own overhead, the median over 10 interleaved pairs of `wouldfail --version` minus a
// bare `node -e 0` on the same machine, so a loaded runner does not fail it; the absolute budget
// (`--version` median <= 120 ms) is gated in the idle reference run, WOULDFAIL_STARTUP_ABSOLUTE=1.
// The no-op run budget (<= 1.0 s) is measured once the run command exists (Phase 3); until then
// this script says so instead of pretending to measure it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, ROOT, readJson } from "./lib/common.mjs";

export const MAX_VERSION_MEDIAN_MS = 120;
/** 120 ms less an idle Node's own ~40 ms start: wouldfail's share of the absolute budget. */
export const MAX_OVERHEAD_MS = 80;
export const RUNS = 10;

/** @param {readonly number[]} values */
export function median(values) {
  if (values.length === 0) {
    throw new Error("median of an empty list");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? 0) + upper) / 2;
}

/** @param {readonly string[]} argv */
function timeNode(argv) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, argv, { encoding: "utf8" });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { ms, status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** @param {readonly string[]} args */
function timeOnce(args) {
  return timeNode([join(ROOT, "bin", "wouldfail.cjs"), ...args]);
}

/**
 * The gate itself (P6-R20), on measured samples: `version[i]` and `baseline[i]` are one
 * interleaved pair. The overhead always gates; the absolute median only when asked.
 * @param {{ version: readonly number[], baseline: readonly number[], absolute: boolean }} samples
 * @returns {{ problems: string[], notes: string[] }}
 */
export function startupVerdict({ version, baseline, absolute }) {
  const overhead = median(version.map((v, i) => v - (baseline[i] ?? 0)));
  const p50 = median(version);
  const node = median(baseline);
  const problems = [];
  if (overhead > MAX_OVERHEAD_MS) {
    problems.push(
      `--version overhead over bare node is ${overhead.toFixed(1)} ms (median of ${version.length} pairs), budget ${MAX_OVERHEAD_MS} ms`,
    );
  }
  if (absolute && p50 > MAX_VERSION_MEDIAN_MS) {
    problems.push(`--version median ${p50.toFixed(1)} ms exceeds ${MAX_VERSION_MEDIAN_MS} ms`);
  }
  const notes = [
    `--version median ${p50.toFixed(1)} ms, bare node ${node.toFixed(1)} ms, overhead ${overhead.toFixed(1)} ms over ${version.length} pairs (budget ${MAX_OVERHEAD_MS} ms overhead${absolute ? `, ${MAX_VERSION_MEDIAN_MS} ms absolute` : `; the ${MAX_VERSION_MEDIAN_MS} ms absolute budget is checked with WOULDFAIL_STARTUP_ABSOLUTE=1`})`,
  ];
  return { problems, notes };
}

function main() {
  if (!existsSync(join(ROOT, "dist", "cli.mjs"))) {
    return finish("check-startup", ["dist/cli.mjs is missing; run `npm run build` first"]);
  }
  const { version } = /** @type {{ version: string }} */ (readJson(join(ROOT, "package.json")));
  // Warm the file cache; not counted.
  timeOnce(["--version"]);
  timeNode(["-e", "0"]);
  const samples = { version: /** @type {number[]} */ ([]), baseline: /** @type {number[]} */ ([]) };
  for (let i = 0; i < RUNS; i++) {
    const run = timeOnce(["--version"]);
    if (run.status !== 0 || run.stdout !== `${version}\n`) {
      return finish("check-startup", [
        `--version run ${i + 1} exited ${run.status} with ${JSON.stringify(run.stdout)}`,
      ]);
    }
    samples.version.push(run.ms);
    samples.baseline.push(timeNode(["-e", "0"]).ms);
  }
  const { problems, notes } = startupVerdict({
    ...samples,
    absolute: process.env["WOULDFAIL_STARTUP_ABSOLUTE"] === "1",
  });
  notes.push("no-op run budget (1.0 s): not measurable until the run command lands in Phase 3");
  return finish("check-startup", problems, notes);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
