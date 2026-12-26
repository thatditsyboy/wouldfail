/**
 * M1 / R-PM6 / P6-W3 (TC-DEM-001, TC-DEM-003): `wouldfail demo` interrupted in the middle of its
 * run, through the real preamble and bundle, removes its temp copy and exits 130. The interrupt
 * handlers are a stack: the run's own stop and the demo's cleanup both run.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions } from "../../scripts/build.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
let root = "";
let tmp = "";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "wf-demo-sig-"));
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "wf-demo-sig-tmp-")));
  mkdirSync(join(root, "bin"));
  copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(root, "bin", "wouldfail.cjs"));
  // The demo finds examples/retry next to the package, as in the npm tarball.
  cpSync(join(repoRoot, "examples", "retry"), join(root, "examples", "retry"), { recursive: true });
  await build(
    bundleOptions({
      entryPoints: { cli: "src/cli/main.ts" },
      outdir: join(root, "dist"),
      version: "0.0.0",
    }),
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const demoDirs = () => readdirSync(tmp).filter((n) => n.startsWith("wouldfail-demo-"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("wouldfail demo and SIGINT", () => {
  it("SIGINT once the run has started removes the demo copy and exits 130", async () => {
    const child = spawn(process.execPath, [join(root, "bin", "wouldfail.cjs"), "demo"], {
      cwd: tmp,
      env: { PATH: process.env["PATH"], HOME: tmp, TMPDIR: tmp },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const exited = new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
    });
    // Mid-run: the copy exists and the run has made its first sandbox root (`tmp-*`).
    const started = Date.now();
    const running = () =>
      demoDirs().length > 0 && readdirSync(tmp).some((n) => n.startsWith("tmp-"));
    while (!running() && child.exitCode === null && Date.now() - started < 150_000) {
      await sleep(25);
    }
    expect(child.exitCode, `the demo ended before it could be interrupted\n${stderr}`).toBeNull();
    expect(demoDirs()).toHaveLength(1);
    child.kill("SIGINT");
    expect(await exited, stderr).toBe(130);
    expect(demoDirs()).toEqual([]);
  }, 180_000);
});

/** An idle-enough host for a wall-clock bar: the 1-minute load below the core count. */
const load = loadavg()[0] ?? 0;
const idle = load < cpus().length;

describe("TC-DEM-007: demo time (indicative; the bar is BT-11's bench)", () => {
  // A wall-clock bar means nothing on a saturated host, so this runs only when the host is idle;
  // the reference-machine numbers come from bench/ttfr.csv (W-34).
  it("wouldfail demo finishes within 30 s through the real bundle", ({ skip }) => {
    if (!idle) {
      // Named skips ruling: not a failure under load, never a silent skip. RC gate P9-11.
      skip(`NOT MEASURED: 1-minute load ${load.toFixed(1)} is not below ${cpus().length} cores`);
    }
    const started = Date.now();
    const out = spawnSync(process.execPath, [join(root, "bin", "wouldfail.cjs"), "demo"], {
      cwd: tmp,
      env: { PATH: process.env["PATH"], HOME: tmp, TMPDIR: tmp },
      encoding: "utf8",
    });
    expect(out.status, out.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThanOrEqual(30_000);
    expect(demoDirs()).toEqual([]);
  }, 60_000);
});
