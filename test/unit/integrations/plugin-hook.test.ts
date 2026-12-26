// The plugin's Stop hook launcher (integrations/claude-plugin/scripts/hook.mjs): never traps,
// never downloads, forwards exactly `hook claude` and stdin, caps stdout (TC-HK-033 shape,
// TC-HK-035, TC-DST-010, N-W30 cap, W-17, SEC-58, M7). It runs against fake binaries here; the
// real `wouldfail hook claude` behind it is Phase 8.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptOutput,
  childEnv,
  commandFor,
  HOOK_ARGS,
  MAX_STDOUT_BYTES,
  NOTICES,
  noticeJson,
  withoutInspector,
} from "../../../integrations/claude-plugin/scripts/hook.mjs";

const SCRIPT_URL = new URL("../../../integrations/claude-plugin/scripts/hook.mjs", import.meta.url);
const SCRIPT = fileURLToPath(SCRIPT_URL);
const STDIN = JSON.stringify({ hook_event_name: "Stop", session_id: "s-1", cwd: "/x" });
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A project dir whose node_modules/.bin/wouldfail runs `body` (a Node script). */
function project(body?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-plugin-hook-"));
  dirs.push(dir);
  if (body !== undefined) {
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "wouldfail"), `#!/usr/bin/env node\n${body}\n`);
    chmodSync(join(bin, "wouldfail"), 0o755);
  }
  return dir;
}

function launch(dir: string | undefined, input = STDIN, code?: string, nodeOptions?: string) {
  const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "" };
  if (nodeOptions !== undefined) {
    env["NODE_OPTIONS"] = nodeOptions;
  }
  if (dir !== undefined) {
    env["CLAUDE_PROJECT_DIR"] = dir;
  }
  const args = code === undefined ? [SCRIPT] : ["--input-type=module", "-e", code];
  const run = spawnSync(process.execPath, args, { input, env, timeout: 20_000 });
  return { status: run.status, stdout: run.stdout.toString("utf8") };
}

/** Records argv and stdin to files in the project, then runs `then`. */
const RECORD = `const fs = require("node:fs"); const path = require("node:path");
const out = path.join(process.env.CLAUDE_PROJECT_DIR, "record.json");
const chunks = []; process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => { fs.writeFileSync(out, JSON.stringify({ argv: process.argv.slice(2), stdin: Buffer.concat(chunks).toString() })); THEN });`;
const recording = (then: string) => RECORD.replace("THEN", then);

describe("launcher: binary missing or unusable (TC-HK-035, W-17)", () => {
  it("allows with the setup notice and exits 0 when the project has no wouldfail", () => {
    const run = launch(project());
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ systemMessage: NOTICES.notInstalled });
    expect(NOTICES.notInstalled).toContain("not on npm yet");
    expect(NOTICES.notInstalled).toContain("/wouldfail:check");
  });

  it("allows with a notice when CLAUDE_PROJECT_DIR is not set", () => {
    const run = launch(undefined);
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ systemMessage: NOTICES.noProject });
  });

  it("allows with a notice when the binary cannot start", () => {
    const dir = project("process.exit(0);");
    chmodSync(join(dir, "node_modules", ".bin", "wouldfail"), 0o644);
    const run = launch(dir);
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ systemMessage: NOTICES.startFailed });
  });
});

describe("launcher: passes the harness input through", () => {
  it("runs exactly `hook claude` with the stdin bytes and forwards a block verbatim (M7)", () => {
    const block = JSON.stringify({ decision: "block", reason: "## wouldfail: FAIL" });
    const dir = project(recording(`process.stdout.write(${JSON.stringify(block)});`));
    const run = launch(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(block);
    const record = JSON.parse(readFileSync(join(dir, "record.json"), "utf8"));
    expect(record).toEqual({ argv: ["hook", "claude"], stdin: STDIN });
    expect(HOOK_ARGS).toEqual(["hook", "claude"]);
  });

  it("prints nothing on a plain allow", () => {
    const run = launch(project(recording("")));
    expect(run).toEqual({ status: 0, stdout: "" });
  });

  it("survives a binary that exits without reading a large stdin", () => {
    const run = launch(project("process.exit(0);"), "x".repeat(4 * 1024 * 1024));
    expect(run).toEqual({ status: 0, stdout: "" });
  });
});

describe("launcher: never traps (FR-72, 03 A2)", () => {
  it.each([
    ["exit 2 with no output", "process.exit(2);"],
    ["exit 4 with no output", "process.exit(4);"],
    ["a crash", "throw new Error('boom');"],
    ["a SIGKILL of itself", "process.kill(process.pid, 'SIGKILL');"],
  ])("%s → exit 0, no block, and a notice (review m2)", (_, body) => {
    const run = launch(project(body));
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ systemMessage: NOTICES.crashed });
  });

  it("a signal to the launcher reaches the binary (review m2)", () => {
    const dir = project(
      "process.on('SIGTERM', () => { require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', '..', 'got-term'), '1'); process.exit(0); }); setTimeout(() => {}, 60_000);",
    );
    const code = `import { runHook } from ${JSON.stringify(SCRIPT_URL.href)}; setTimeout(() => process.kill(process.pid, "SIGTERM"), 1500); await runHook();`;
    const run = launch(dir, STDIN, code);
    expect(run.status).toBe(0);
    expect(existsSync(join(dir, "got-term"))).toBe(true);
  });

  it.each([
    ["plain text", "process.stdout.write('blocked!');"],
    ["a JSON array", "process.stdout.write('[]');"],
    ["continue:false", "process.stdout.write(JSON.stringify({ continue: false }));"],
    ["a block with no reason", "process.stdout.write(JSON.stringify({ decision: 'block' }));"],
    [
      "more than the stdout cap",
      `process.stdout.write(JSON.stringify({ decision: "block", reason: "x".repeat(${MAX_STDOUT_BYTES}) }));`,
    ],
    [
      "more than the cap in many small writes",
      `process.stdout.write('{"decision":"block","reason":"'); for (let i = 0; i < 200; i++) process.stdout.write("y".repeat(100)); process.stdout.write('"}');`,
    ],
  ])("%s → allowed with a notice", (_, body) => {
    const run = launch(project(body));
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ systemMessage: NOTICES.badOutput });
  });

  it("kills a binary that outlives the timeout and allows the stop", () => {
    const dir = project("setTimeout(() => {}, 60_000);");
    const code = `import { runHook } from ${JSON.stringify(SCRIPT_URL.href)}; await runHook({ timeoutMs: 300 });`;
    const started = Date.now();
    const run = launch(dir, STDIN, code);
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ systemMessage: NOTICES.timedOut });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("acceptOutput (W-30 stdout cap)", () => {
  it("accepts exactly the cap and refuses one byte more", () => {
    const shell = JSON.stringify({ decision: "block", reason: "" });
    const atCap = JSON.stringify({
      decision: "block",
      reason: "r".repeat(MAX_STDOUT_BYTES - shell.length),
    });
    expect(Buffer.byteLength(atCap)).toBe(MAX_STDOUT_BYTES);
    expect(acceptOutput(Buffer.from(atCap))).toBe(atCap);
    expect(acceptOutput(Buffer.from(`${atCap} `))).toBeNull();
  });

  it("accepts a notice and refuses unknown keys or a reason without a block", () => {
    expect(acceptOutput(Buffer.from('{"systemMessage":"wouldfail: PASS"}'))).not.toBeNull();
    expect(acceptOutput(Buffer.from('{"reason":"x"}'))).toBeNull();
    expect(acceptOutput(Buffer.from('{"hookSpecificOutput":{}}'))).toBeNull();
    expect(acceptOutput(Buffer.from("  \n"))).toBe("");
  });

  it("keeps every notice well under the cap", () => {
    for (const message of Object.values(NOTICES)) {
      expect(Buffer.byteLength(noticeJson(message))).toBeLessThan(500);
    }
  });
});

describe("launcher source (SEC-58)", () => {
  it("imports only local process and file modules: no network, no package manager", () => {
    const source = readFileSync(SCRIPT, "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual([
      "node:child_process",
      "node:fs",
      "node:inspector",
      "node:path",
      "node:url",
    ]);
    expect(source).not.toMatch(/\bfetch\(|node:https?|node:net|node:dns|shell:\s*true/);
  });
});

describe("no debugger entry (P8-W7, delta NB1)", () => {
  it("NODE_OPTIONS loses every --inspect and --debug flag, and nothing else", () => {
    expect(withoutInspector(undefined)).toBeUndefined();
    expect(withoutInspector("--inspect")).toBeUndefined();
    expect(
      withoutInspector(
        "--max-old-space-size=100 --inspect-brk=0 --inspect-port 9229 --debug-port=1 -r ./x.js",
      ),
    ).toBe("--max-old-space-size=100 -r ./x.js");
    const env = childEnv({ PATH: "/bin", NODE_OPTIONS: "--inspect=0 --no-warnings" });
    expect(env).toEqual({ PATH: "/bin", NODE_OPTIONS: "--no-warnings" });
    expect(childEnv({ NODE_OPTIONS: "--inspect" })).toEqual({});
  });

  it("the package's bin/wouldfail.cjs runs through this Node with --disable-sigusr1; a shim runs as is", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-plugin-cmd-"));
    dirs.push(dir);
    const real = join(dir, "wouldfail.cjs");
    writeFileSync(real, "");
    const link = join(dir, "wouldfail");
    symlinkSync(real, link);
    const command = commandFor(link);
    expect(command.file).toBe(process.execPath);
    expect(command.args).toEqual([
      ...(process.allowedNodeEnvironmentFlags.has("--disable-sigusr1")
        ? ["--disable-sigusr1"]
        : []),
      expect.stringMatching(/wouldfail\.cjs$/),
      "hook",
      "claude",
    ]);
    const shim = join(dir, "shim");
    writeFileSync(shim, "#!/bin/sh\n");
    expect(commandFor(shim)).toEqual({ file: shim, args: ["hook", "claude"] });
  });

  it("refuses to run with its own debugger flag: NOT MEASURED notice, exit 0, binary not started", () => {
    const dir = project(recording('process.stdout.write(\'{"decision":"block","reason":"x"}\');'));
    const run = launch(dir, STDIN, undefined, "--inspect-port=0");
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ systemMessage: NOTICES.debugger });
    expect(existsSync(join(dir, "record.json"))).toBe(false);
  });

  it("SIGUSR1 to the launcher opens no inspector and the binary's answer still comes through", () => {
    const dir = project(
      "setTimeout(() => process.stdout.write(JSON.stringify({ decision: 'block', reason: 'real' })), 1500);",
    );
    const code = `import { runHook } from ${JSON.stringify(SCRIPT_URL.href)}; setTimeout(() => process.kill(process.pid, "SIGUSR1"), 300); await runHook();`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      input: STDIN,
      env: { PATH: process.env["PATH"] ?? "", CLAUDE_PROJECT_DIR: dir },
      timeout: 20_000,
    });
    expect(run.status).toBe(0);
    expect(run.stderr.toString("utf8")).not.toContain("Debugger listening");
    expect(JSON.parse(run.stdout.toString("utf8"))).toEqual({ decision: "block", reason: "real" });
  });
});
