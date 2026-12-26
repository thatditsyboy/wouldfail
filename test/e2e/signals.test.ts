/**
 * Signals and SIGKILL through the real bundle (R-PM6, OQ-13, BT-14, Q16; TC-CLN-002, TC-CLN-003,
 * TC-CLN-005, TC-CLN-021, TC-CLN-022, TC-CLN-025, N-PM-18, TC-SEC-033). A vitest fixture whose test sleeps keeps the baseline
 * running while the run is signalled.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions } from "../../scripts/build.mjs";
import {
  CALM_CONFIG,
  createFixtureRepo,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const TMP = realpathSync(tmpdir());
let bundle = "";
let repo: FixtureRepo;

beforeAll(async () => {
  bundle = mkdtempSync(join(tmpdir(), "wf-sig-"));
  mkdirSync(join(bundle, "bin"));
  copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(bundle, "bin", "wouldfail.cjs"));
  await build(
    bundleOptions({
      entryPoints: { cli: "src/cli/main.ts" },
      outdir: join(bundle, "dist"),
      version: "0.0.0",
      testFaults: true,
    }),
  );
  repo = createFixtureRepo({
    base: {
      ...CALM_CONFIG,
      "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
      "src/a.ts": "export const a = 1;\n",
      "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
    },
    head: {
      "src/a.ts": "export function a(x: number): boolean {\n  return x > 1;\n}\n",
      "test/a.test.ts": [
        'import { expect, it } from "vitest";',
        'import { a } from "../src/a.ts";',
        'it("slow", async () => {',
        "  await new Promise((r) => setTimeout(r, 20000));",
        "  expect(a(2)).toBe(true);",
        "}, 60000);",
        "",
      ].join("\n"),
    },
  });
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(
      join(dirname(repoRoot), "wouldfail", "node_modules"),
      join(repo.dir, "node_modules"),
    );
  }
});

afterAll(() => {
  repo.cleanup();
  rmSync(bundle, { recursive: true, force: true });
});

function rootsOf(pid: number): string[] {
  return readdirSync(TMP)
    .filter((n) => /^tmp-/.test(n))
    .filter((n) => {
      try {
        return (
          (JSON.parse(readFileSync(join(TMP, n, ".owner.json"), "utf8")) as { pid: number }).pid ===
          pid
        );
      } catch {
        return false;
      }
    })
    .map((n) => join(TMP, n));
}

function processesMentioning(fragments: readonly string[]): string[] {
  const ps = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
  return ps.split("\n").filter((line) => fragments.some((f) => line.includes(f)));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) {
      return true;
    }
    await sleep(100);
  }
  return check();
}

async function startRun(): Promise<{ child: ReturnType<typeof spawn>; roots: string[] }> {
  const child = spawn(process.execPath, [join(bundle, "bin", "wouldfail.cjs"), "main...feature"], {
    cwd: repo.dir,
    env: { PATH: process.env["PATH"] ?? "", HOME: repo.home, TMPDIR: TMP },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const pid = child.pid as number;
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  child.on("exit", () => {
    if (process.env["WF_DEBUG_SIGNALS"] !== undefined) {
      process.stderr.write(`child stderr: ${stderr}\n`);
    }
  });
  // Wait until the run roots exist and the baseline child is running.
  await until(() => rootsOf(pid).length >= 2, 15_000);
  await sleep(1500);
  return { child, roots: rootsOf(pid) };
}

describe.skipIf(process.platform === "win32")("signals (R-PM6, BT-14, TC-CLN-003)", () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)(
    "%s: exit %i within 2 s; nothing live within 2 s; nothing left within 30 s",
    async (signal, code) => {
      const before = repo.git(["status", "--porcelain"]);
      const { child, roots } = await startRun();
      expect(roots.length).toBeGreaterThanOrEqual(2);
      const exited = new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
      const sent = Date.now();
      child.kill(signal);
      const status = await exited;
      expect(status).toBe(code);
      expect(Date.now() - sent).toBeLessThan(2000);
      expect(await until(() => processesMentioning(roots).length === 0, 2000)).toBe(true);
      expect(roots.every((r) => !existsSync(r))).toBe(true);
      expect(await until(() => rootsOf(child.pid as number).length === 0, 30_000)).toBe(true);
      expect(repo.git(["status", "--porcelain"])).toBe(before);
    },
    90_000,
  );

  it("SIGKILL of wouldfail alone: the reaper kills the run and deletes its roots (TC-CLN-005, TC-CLN-022)", async () => {
    const before = repo.git(["status", "--porcelain"]);
    const { child, roots } = await startRun();
    expect(roots.length).toBeGreaterThanOrEqual(2);
    child.kill("SIGKILL");
    expect(await until(() => processesMentioning(roots).length === 0, 2000)).toBe(true);
    expect(await until(() => roots.every((r) => !existsSync(r)), 30_000)).toBe(true);
    expect(repo.git(["status", "--porcelain"])).toBe(before);
  }, 90_000);
});

describe.skipIf(process.platform === "win32")("TC-CLN-002 SIGINT mid-mutation", () => {
  it("WOULDFAIL_TEST_FAULT=mid-mutant: exit 130, tree unchanged, run roots gone", async () => {
    const fast = createFixtureRepo({
      base: {
        ...CALM_CONFIG,
        "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
        "src/a.ts": "export const a = 1;\n",
        "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      head: {
        "src/a.ts": "export function a(x: number): boolean {\n  return x > 1;\n}\n",
        "test/a.test.ts":
          'import { expect, it } from "vitest";\nimport { a } from "../src/a.ts";\nit("a", () => {\n  expect(a(2)).toBe(true);\n});\n',
      },
    });
    try {
      if (!linkDeps(fast, "vitest@4.1.12")) {
        symlinkSync(
          join(dirname(repoRoot), "wouldfail", "node_modules"),
          join(fast.dir, "node_modules"),
        );
      }
      const before = fast.git(["status", "--porcelain"]);
      const child = spawn(
        process.execPath,
        [join(bundle, "bin", "wouldfail.cjs"), "main...feature"],
        {
          cwd: fast.dir,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: fast.home,
            TMPDIR: TMP,
            WOULDFAIL_TEST_FAULT: "mid-mutant",
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      const exited = new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
      expect(await until(() => stderr.includes("paused mid-mutant"), 120_000)).toBe(true);
      const roots = rootsOf(child.pid as number);
      expect(roots.length, stderr).toBeGreaterThanOrEqual(2);
      const sent = Date.now();
      child.kill("SIGINT");
      const code = await exited;
      expect(code, stderr).toBe(130);
      expect(Date.now() - sent).toBeLessThan(2000);
      expect(await until(() => roots.every((r) => !existsSync(r)), 30_000)).toBe(true);
      expect(fast.git(["status", "--porcelain"])).toBe(before);
    } finally {
      fast.cleanup();
    }
  }, 180_000);
});

describe.skipIf(process.platform === "win32")("P8-W7: SIGUSR1 to wouldfail from a test", () => {
  it("a test that sends SIGUSR1 to its wouldfail ancestor opens no inspector and changes nothing", async () => {
    const probe = createFixtureRepo({
      base: {
        ...CALM_CONFIG,
        "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
        "src/a.ts": "export const a = 1;\n",
        "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      head: {
        "src/a.ts": "export function a(x: number): boolean {\n  return x > 1;\n}\n",
        "test/a.test.ts": [
          'import { execFileSync } from "node:child_process";',
          'import { expect, it } from "vitest";',
          'import { a } from "../src/a.ts";',
          'it("pokes", () => {',
          "  // Only the wouldfail process itself: never anything above it.",
          "  let pid = process.pid;",
          "  for (let i = 0; i < 8 && pid > 1; i++) {",
          '    const ppid = Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)]).toString().trim());',
          '    const cmd = execFileSync("/bin/ps", ["-o", "command=", "-p", String(ppid)]).toString();',
          '    if (cmd.includes("wouldfail.cjs")) { process.kill(ppid, "SIGUSR1"); break; }',
          "    pid = ppid;",
          "  }",
          "  expect(a(2)).toBe(true);",
          "});",
          "",
        ].join("\n"),
      },
    });
    try {
      if (!linkDeps(probe, "vitest@4.1.12")) {
        symlinkSync(
          join(dirname(repoRoot), "wouldfail", "node_modules"),
          join(probe.dir, "node_modules"),
        );
      }
      const result = await new Promise<{ code: number | null; stderr: string; stdout: string }>(
        (resolve) => {
          const child = spawn(
            process.execPath,
            [join(bundle, "bin", "wouldfail.cjs"), "main...feature", "--format", "json"],
            {
              cwd: probe.dir,
              env: { PATH: process.env["PATH"] ?? "", HOME: probe.home, TMPDIR: TMP },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout?.on("data", (d: Buffer) => {
            stdout += d.toString();
          });
          child.stderr?.on("data", (d: Buffer) => {
            stderr += d.toString();
          });
          child.on("exit", (code) => resolve({ code, stderr, stdout }));
        },
      );
      expect(result.stderr).not.toContain("Debugger listening");
      expect([0, 1]).toContain(result.code);
      const report = JSON.parse(result.stdout) as { summary: { error: unknown } };
      expect(report.summary.error).toBeNull();
    } finally {
      probe.cleanup();
    }
  }, 240_000);
});
