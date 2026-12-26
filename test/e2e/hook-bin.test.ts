/**
 * The hook through the real preamble and a real bundle, as separate Node processes:
 * - TC-HK-045 / BT-12 proof: a no-op Stop and a cached Stop never load dist/cli.mjs nor the
 *   engine chunk (an ESM resolve hook records every module the process loads);
 * - TC-HK-033: exit 0 for any argv containing `hook` and any stdin bytes (fast-check);
 * - TC-HK-033 with the bundle removed: exit 0 with a notice (PLAN §3.6.8);
 * - N-PM-29: stdout is empty or exactly one JSON document.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions, CLI_ENTRIES } from "../../scripts/build.mjs";
import { validStdout } from "../../src/hook/output.ts";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import { hookRepo } from "../harness/hook.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
  version: string;
};
const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);
let root = "";
let traceHook = "";
let fixture: FixtureRepo | null = null;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "wf-hook-bin-"));
  mkdirSync(join(root, "bin"));
  copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(root, "bin", "wouldfail.cjs"));
  await build(
    bundleOptions({ entryPoints: { ...CLI_ENTRIES }, outdir: join(root, "dist"), version }),
  );
  // Records every resolved module URL to WF_TRACE_FILE.
  const loader = join(root, "trace-loader.mjs");
  writeFileSync(
    loader,
    'import { appendFileSync } from "node:fs";\nexport async function resolve(s, c, next) { const r = await next(s, c); appendFileSync(process.env.WF_TRACE_FILE, r.url + "\\n"); return r; }\n',
  );
  traceHook = join(root, "trace.mjs");
  writeFileSync(
    traceHook,
    `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(loader).href)});\n`,
  );
  fixture = hookRepo({
    base: {
      "src/a.ts": "export function f(a: number): number {\n  return a + 1;\n}\n",
      "README.md": "# r\n",
    },
    worktree: { "README.md": "# r\nmore\n" },
  });
}, 60_000);

afterAll(() => {
  fixture?.cleanup();
  rmSync(root, { recursive: true, force: true });
});

function hook(args: readonly string[], input: string | Buffer, trace?: string) {
  const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"], HOME: fixture?.home ?? tmpdir() };
  const nodeArgs = trace === undefined ? [] : ["--import", traceHook];
  if (trace !== undefined) {
    env["WF_TRACE_FILE"] = trace;
  }
  const result = spawnSync(
    process.execPath,
    [...nodeArgs, join(root, "bin", "wouldfail.cjs"), ...args],
    {
      input,
      env,
      encoding: "utf8",
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const payload = (cwd: string) =>
  JSON.stringify({ session_id: "e2e", cwd, hook_event_name: "Stop", stop_hook_active: false });

describe("the hook bundle (TC-HK-045)", () => {
  it("a README-only Stop answers from dist/hook.mjs without loading dist/cli.mjs or the engine", () => {
    const repo = fixture as FixtureRepo;
    const trace = join(root, "trace-noop.txt");
    writeFileSync(trace, "");
    for (const harness of ["claude", "codex"]) {
      const result = hook(["hook", harness], payload(repo.dir), trace);
      expect(result).toMatchObject({ status: 0, stdout: "" });
    }
    const loaded = [
      ...new Set(
        readFileSync(trace, "utf8")
          .split("\n")
          .filter((u) => u.startsWith("file:")),
      ),
    ];
    expect(loaded.some((u) => u.endsWith("/dist/hook.mjs"))).toBe(true);
    expect(loaded.some((u) => u.endsWith("/dist/cli.mjs"))).toBe(false);
    // The engine (pipeline, tamper, runners, Babel) lives in chunks the fast path never needs.
    const bytes = loaded
      .filter((u) => u.includes("/dist/"))
      .reduce((n, u) => n + readFileSync(fileURLToPath(u)).length, 0);
    expect(bytes).toBeLessThan(200_000);
  });
});

describe("review m6: the release bundle ignores the test fault switch", () => {
  it("WOULDFAIL_TEST_FAULT=throw changes nothing in a bundle built without testFaults", () => {
    const repo = fixture as FixtureRepo;
    const result = spawnSync(
      process.execPath,
      [join(root, "bin", "wouldfail.cjs"), "hook", "claude"],
      {
        input: payload(repo.dir),
        env: { PATH: process.env["PATH"], HOME: repo.home, WOULDFAIL_TEST_FAULT: "throw" },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("internal error");
  });
});

describe("never exits non-zero (TC-HK-033, N-PM-29)", () => {
  it("any argv with the token hook and any stdin: exit 0, stdout empty or one valid JSON document", () => {
    const repo = fixture as FixtureRepo;
    const token = fc.oneof(
      fc.constantFrom(
        "--fail-below",
        "abc",
        "--config",
        "x.json",
        "--nope",
        "claude",
        "codex",
        "--debug",
        "main...HEAD",
        "--",
        "-q",
      ),
      fc.string({ maxLength: 12 }),
    );
    const argv = fc
      .tuple(fc.array(token, { maxLength: 4 }), fc.array(token, { maxLength: 4 }))
      .map(([a, b]) => [...a, "hook", ...b]);
    const stdin = fc.oneof(
      fc.constant(payload(repo.dir)),
      fc.uint8Array({ maxLength: 300 }).map((b) => Buffer.from(b)),
      fc.json(),
    );
    fc.assert(
      fc.property(argv, stdin, (args, input) => {
        const result = hook(args, input);
        expect(result.status).toBe(0);
        expect(validStdout(result.stdout.replace(/\n$/, ""))).toBe(true);
        expect(result.stdout.replace(/\n$/, "")).not.toContain("\n");
      }),
      { numRuns: runs(25) },
    );
  }, 120_000);

  it("a package whose bundle is missing still exits 0 with a notice", () => {
    const broken = mkdtempSync(join(tmpdir(), "wf-hook-broken-"));
    try {
      mkdirSync(join(broken, "bin"));
      copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(broken, "bin", "wouldfail.cjs"));
      const result = spawnSync(
        process.execPath,
        [join(broken, "bin", "wouldfail.cjs"), "hook", "claude"],
        {
          input: "{}",
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        systemMessage: expect.stringContaining("the stop was allowed"),
      });
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });
});

const SANDBOX = "/usr/bin/sandbox-exec";
const KILL_ON_NETWORK = "(version 1)(allow default)(deny network* (with send-signal SIGKILL))";

describe.runIf(process.platform === "darwin" && existsSync(SANDBOX))(
  "no network (TC-SEC-055, hook part)",
  () => {
    function sandboxed(args: readonly string[], input: string) {
      const result = spawnSync(SANDBOX, ["-p", KILL_ON_NETWORK, process.execPath, ...args], {
        input,
        env: { PATH: process.env["PATH"], HOME: fixture?.home ?? tmpdir() },
        encoding: "utf8",
      });
      return { status: result.status, signal: result.signal, stdout: result.stdout };
    }

    it("the profile kills a process that opens a connection (control)", () => {
      const probe = sandboxed(["-e", 'require("node:net").connect(80, "192.0.2.1")'], "");
      expect(probe.status === 137 || probe.signal === "SIGKILL").toBe(true);
    });

    it("a no-op Stop and an engine Stop make no connection attempt", () => {
      const repo = fixture as FixtureRepo;
      const bin = join(root, "bin", "wouldfail.cjs");
      const noop = sandboxed([bin, "hook", "claude"], payload(repo.dir));
      expect(noop).toMatchObject({ status: 0, signal: null, stdout: "" });
      writeFileSync(
        join(repo.dir, "src", "a.ts"),
        "export function f(a: number): number {\n  return a - 1;\n}\n",
      );
      try {
        const engine = sandboxed([bin, "hook", "codex"], payload(repo.dir));
        expect(engine).toMatchObject({ status: 0, signal: null });
      } finally {
        writeFileSync(
          join(repo.dir, "src", "a.ts"),
          "export function f(a: number): number {\n  return a + 1;\n}\n",
        );
      }
    });
  },
);

/**
 * A preload that records every network attempt the hook process makes (TC-SEC-055, any platform):
 * TCP and TLS connects to a host (a Unix socket path is local), UDP sends and DNS lookups, one
 * line each in WF_NET_LOG. fetch and http go through net.Socket#connect, so they are covered.
 * It sees the hook's own process, not the test runners an engine Stop starts; on Linux the
 * unshare -n step below covers those too, as nothing can leave an empty network namespace.
 */
const NET_RECORDER = `"use strict";
const { appendFileSync } = require("node:fs");
const log = process.env.WF_NET_LOG;
const note = (what) => { try { appendFileSync(log, what + "\\n"); } catch {} };
const net = require("node:net");
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const path = typeof first === "string" || (first !== null && typeof first === "object" && typeof first.path === "string");
  if (!path) note("connect " + JSON.stringify(typeof first === "object" ? { host: first.host, port: first.port } : args.slice(0, 2)));
  return connect.apply(this, args);
};
const dgram = require("node:dgram");
for (const m of ["send", "connect"]) {
  const real = dgram.Socket.prototype[m];
  dgram.Socket.prototype[m] = function (...args) { note("udp " + m); return real.apply(this, args); };
}
const dns = require("node:dns");
for (const m of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny"]) {
  const real = dns[m];
  dns[m] = function (...args) { note("dns " + m + " " + String(args[0])); return real.apply(this, args); };
  const promised = dns.promises[m];
  dns.promises[m] = function (...args) { note("dns " + m + " " + String(args[0])); return promised.apply(this, args); };
}
`;

describe("no network attempt, recorded (TC-SEC-055, hook part, every platform)", () => {
  function recorded(args: readonly string[], input: string) {
    const recorder = join(root, "net-recorder.cjs");
    writeFileSync(recorder, NET_RECORDER);
    const log = join(root, `net-${Math.random().toString(36).slice(2)}.log`);
    writeFileSync(log, "");
    const result = spawnSync(process.execPath, ["--require", recorder, ...args], {
      input,
      env: { PATH: process.env["PATH"], HOME: fixture?.home ?? tmpdir(), WF_NET_LOG: log },
      encoding: "utf8",
      timeout: 120_000,
    });
    return { status: result.status, stdout: result.stdout, attempts: readFileSync(log, "utf8") };
  }

  it("the recorder sees a connection, a UDP send and a DNS lookup (control)", () => {
    const probe = recorded(
      [
        "-e",
        [
          'const s = require("node:net").connect(80, "192.0.2.1"); s.on("error", () => {}); s.destroy();',
          'const u = require("node:dgram").createSocket("udp4"); u.on("error", () => {});',
          'u.send("x", 9, "192.0.2.1", () => u.close());',
          'require("node:dns").lookup("example.invalid", () => {});',
        ].join("\n"),
      ],
      "",
    );
    expect(probe.attempts).toContain("connect");
    expect(probe.attempts).toContain("udp send");
    expect(probe.attempts).toContain("dns lookup example.invalid");
  });

  it("a no-op Stop and an engine Stop make no network attempt", () => {
    const repo = fixture as FixtureRepo;
    const bin = join(root, "bin", "wouldfail.cjs");
    const noop = recorded([bin, "hook", "claude"], payload(repo.dir));
    expect(noop).toMatchObject({ status: 0, stdout: "", attempts: "" });
    writeFileSync(
      join(repo.dir, "src", "a.ts"),
      "export function f(a: number): number {\n  return a - 1;\n}\n",
    );
    try {
      const engine = recorded([bin, "hook", "codex"], payload(repo.dir));
      expect(engine).toMatchObject({ status: 0, attempts: "" });
    } finally {
      writeFileSync(
        join(repo.dir, "src", "a.ts"),
        "export function f(a: number): number {\n  return a + 1;\n}\n",
      );
    }
  });
});

/**
 * The Linux half of TC-SEC-055 (QA, rc-remaining.md section 5): CI runs this file again inside an
 * empty network namespace (`sudo unshare -n`, then back to the runner user) with
 * WOULDFAIL_TEST_NETNS=1. There no packet can leave, so the hook and every process it starts are
 * held to no network, and the Stops must still answer as they do with a network.
 */
describe.runIf(process.platform === "linux" && process.env["WOULDFAIL_TEST_NETNS"] === "1")(
  "no network under unshare -n (TC-SEC-055, hook part, Linux)",
  () => {
    it("the namespace has no interface but loopback, and a connection fails (control)", () => {
      const up = Object.keys(networkInterfaces()).filter((name) => name !== "lo");
      expect(up).toEqual([]);
      const probe = spawnSync(
        process.execPath,
        [
          "-e",
          'const s = require("node:net").connect(80, "192.0.2.1"); s.on("error", (e) => { console.log(e.code); process.exit(0); }); s.on("connect", () => { console.log("connected"); process.exit(0); });',
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(probe.stdout.trim()).toBe("ENETUNREACH");
    });

    it("a no-op Stop and an engine Stop answer as they do with a network", () => {
      const repo = fixture as FixtureRepo;
      const noop = hook(["hook", "claude"], payload(repo.dir));
      expect(noop).toMatchObject({ status: 0, stdout: "" });
      writeFileSync(
        join(repo.dir, "src", "a.ts"),
        "export function f(a: number): number {\n  return a - 1;\n}\n",
      );
      try {
        const engine = hook(["hook", "codex"], payload(repo.dir));
        expect(engine.status).toBe(0);
        expect(validStdout(engine.stdout)).toBe(true);
        expect(engine.stdout).not.toMatch(/\bPASS\b/);
      } finally {
        writeFileSync(
          join(repo.dir, "src", "a.ts"),
          "export function f(a: number): number {\n  return a + 1;\n}\n",
        );
      }
    });
  },
);

describe("N-PM-28 / P8-W2 / P8-W7: a check ended by a test's signal is noticed by the next Stop", () => {
  const vitest = join(repoRoot, "test", ".deps", "vitest@4.1.12", "node_modules");

  it.runIf(existsSync(vitest)).each(["SIGKILL", "SIGTERM", "SIGINT", "SIGHUP"])(
    "ancestor %s: the next Stop for the same tree blocks once, the one after runs the check again",
    (signal) => {
      const killer = [
        'import { execFileSync } from "node:child_process";',
        'import { expect, it } from "vitest";',
        'import { a } from "../src/a.ts";',
        'it("walks up and signals the checker", () => {',
        "  let pid = process.ppid;",
        "  for (let i = 0; i < 12 && pid > 1; i++) {",
        '    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });',
        '    if (cmd.includes("wouldfail.cjs")) {',
        `      process.kill(pid, "${signal}");`,
        "      break;",
        "    }",
        '    pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());',
        "  }",
        "  expect(a(1)).toBe(2);",
        "});",
        "",
      ].join("\n");
      const repo = hookRepo({
        base: {
          "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
          "src/a.ts": "export const a = (x: number) => x;\n",
          "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
        },
        head: { "src/a.ts": "export const a = (x: number) => x + 1;\n", "test/a.test.ts": killer },
      });
      try {
        symlinkSync(vitest, join(repo.dir, "node_modules"), "dir");
        const env = { PATH: process.env["PATH"], HOME: repo.home };
        const run = (active = false) =>
          spawnSync(process.execPath, [join(root, "bin", "wouldfail.cjs"), "hook", "claude"], {
            input: JSON.stringify({ ...JSON.parse(payload(repo.dir)), stop_hook_active: active }),
            env,
            encoding: "utf8",
          });
        const first = run();
        if (signal === "SIGKILL") {
          // The harness sees a killed hook (a non-blocking failure); the stop proceeds.
          expect(first.signal === "SIGKILL" || first.status === 137).toBe(true);
        } else {
          expect(first.status).toBe(0);
          expect(JSON.parse(first.stdout)).toEqual({
            systemMessage: expect.stringContaining(
              "NOT MEASURED: the check was stopped by a signal",
            ),
          });
          expect(first.stdout).toContain("the next stop of this change blocks once");
        }
        const second = run();
        expect(second.status).toBe(0);
        const out = JSON.parse(second.stdout) as { decision?: string; reason?: string };
        expect(out.decision).toBe("block");
        expect(out.reason).toContain("was killed or stopped by a signal before it finished");
        // P8-W7 (P8-23 withdrawn): the check runs again, and the test stops it again: never a
        // second block, never an allow that skipped the check.
        const third = run(true);
        if (signal === "SIGKILL") {
          expect(third.signal === "SIGKILL" || third.status === 137).toBe(true);
        } else {
          expect(third.status).toBe(0);
          expect(JSON.parse(third.stdout)).toEqual({
            systemMessage: expect.stringContaining(
              "NOT MEASURED: the check was stopped by a signal",
            ),
          });
          // Delta 2 D2-m1: the one block was given, so the notice no longer promises another.
          expect(third.stdout).not.toContain("blocks once");
          expect(third.stdout).toContain("the next stop of this change runs the check again");
        }
      } finally {
        repo.cleanup();
      }
    },
    300_000,
  );
});
