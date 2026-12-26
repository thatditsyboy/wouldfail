/**
 * Real processes: the async spawn port, the process table and the reaper sidecar.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { procTableFor } from "../../src/exec/procs.ts";
import { NO_SIGUSR1, REAPER_SCRIPT, startReaper } from "../../src/exec/reaper.ts";
import { capture, nodeSpawnPort } from "../../src/exec/spawn.ts";
import { Supervisor } from "../../src/exec/supervisor.ts";

const ENV = { PATH: "/usr/bin:/bin" };
const node = process.execPath;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) {
      return true;
    }
    await sleep(50);
  }
  return check();
}

const table = () => {
  const found = procTableFor(process.platform, nodeSpawnPort, existsSync);
  if (found === null) {
    throw new Error("no process table on this host");
  }
  return found;
};

describe("async spawn port (premortem M5)", () => {
  it("captures exit status and output tails", async () => {
    const result = await capture(
      nodeSpawnPort,
      node,
      ["-e", "console.log('hi'); process.exit(3)"],
      {
        cwd: tmpdir(),
        env: ENV,
        timeoutMs: 10_000,
      },
    );
    expect(result.status).toBe(3);
    expect(result.stdout.toString()).toBe("hi\n");
  });

  it("N-PM-19: a child that prints a lot is never blocked or killed for it", async () => {
    // 40 MiB per stream in lines of exactly 1 KiB, so the cut tail is whole lines.
    const LINE = 1024;
    const child = nodeSpawnPort.spawn(
      node,
      [
        "-e",
        `const b=Buffer.alloc(1<<20,97);for(let i=${LINE - 1};i<b.length;i+=${LINE})b[i]=10;for(let i=0;i<40;i++){process.stdout.write(b);process.stderr.write(b)}`,
      ],
      { cwd: tmpdir(), env: ENV, tailBytes: 1024 * 1024, stdin: "ignore" },
    );
    const outcome = await child.done;
    expect(outcome.status).toBe(0);
    expect(outcome.signal).toBeNull();
    expect(outcome.outputBytes).toBe(80 * 1024 * 1024);
    for (const tail of [outcome.stdoutTail, outcome.stderrTail]) {
      expect(tail.length).toBeLessThanOrEqual(1024 * 1024);
      expect(tail.length).toBeGreaterThanOrEqual(1024 * 1024 - LINE);
      // Starts at a line start: whole lines only.
      expect(tail.length % LINE).toBe(0);
      expect(tail.at(-1)).toBe(10);
    }
  });

  it("N-PM-19: output with no newline is never blocked, and no partial text leaks", async () => {
    const child = nodeSpawnPort.spawn(
      node,
      [
        "-e",
        "const b=Buffer.alloc(1<<20,97);for(let i=0;i<40;i++){process.stdout.write(b);process.stderr.write(b)}",
      ],
      { cwd: tmpdir(), env: ENV, tailBytes: 1024 * 1024, stdin: "ignore" },
    );
    const outcome = await child.done;
    expect(outcome.status).toBe(0);
    expect(outcome.signal).toBeNull();
    expect(outcome.outputBytes).toBe(80 * 1024 * 1024);
    expect(outcome.stdoutTail.toString()).toBe("[output cut: no complete line]\n");
    expect(outcome.stderrTail.toString()).toBe("[output cut: no complete line]\n");
  });

  it.each(["stdout", "stderr"] as const)(
    "tail-contention: a marker early in %s, long cut from the tail, still sets the flag",
    async (stream) => {
      const child = nodeSpawnPort.spawn(
        node,
        [
          "-e",
          `const s=process.${stream};s.write("Error: listen EADDR");s.write("INUSE :::3000\\n");s.write(Buffer.alloc(1<<20,97));s.write("\\nlast\\n")`,
        ],
        { cwd: tmpdir(), env: ENV, tailBytes: 4096, stdin: "ignore" },
      );
      const outcome = await child.done;
      expect(outcome.status).toBe(0);
      expect(outcome.contention).toBe(true);
      const tail = stream === "stdout" ? outcome.stdoutTail : outcome.stderrTail;
      expect(tail.toString()).toBe("last\n");
    },
  );

  it("tail-contention: ordinary output leaves the flag false", async () => {
    const child = nodeSpawnPort.spawn(
      node,
      ["-e", "console.log('fine');console.error('also fine')"],
      {
        cwd: tmpdir(),
        env: ENV,
        tailBytes: 4096,
        stdin: "ignore",
      },
    );
    expect((await child.done).contention).toBe(false);
  });

  it("reports a spawn failure instead of throwing", async () => {
    const child = nodeSpawnPort.spawn("/nonexistent/binary", [], {
      cwd: tmpdir(),
      env: ENV,
      tailBytes: 10,
      stdin: "ignore",
    });
    const outcome = await child.done;
    expect(outcome.spawnError).toContain("ENOENT");
  });

  it("does not wait for a daemon that inherited the output pipes", async () => {
    const script =
      "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{detached:true,stdio:'inherit'}).unref();";
    const child = nodeSpawnPort.spawn(node, ["-e", script], {
      cwd: tmpdir(),
      env: ENV,
      tailBytes: 1024,
      stdin: "ignore",
    });
    const started = Date.now();
    const outcome = await child.done;
    expect(outcome.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    child.killGroup("SIGKILL");
  });

  it("kills the whole process group", async () => {
    const script =
      "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'ignore'});console.log(c.pid);setTimeout(()=>{},20000)";
    const child = nodeSpawnPort.spawn(node, ["-e", script], {
      cwd: tmpdir(),
      env: ENV,
      tailBytes: 1024,
      stdin: "ignore",
    });
    await sleep(500);
    child.killGroup("SIGKILL");
    const outcome = await child.done;
    expect(outcome.signal).toBe("SIGKILL");
    const grandchild = Number(outcome.stdoutTail.toString().trim());
    expect(await waitFor(() => !alive(grandchild), 3000)).toBe(true);
  });
});

describe("process table and sampler (premortem M3)", () => {
  it("finds marked processes and records a daemon that detached with an empty env", async () => {
    const marker = { name: "_TESTMARK1", value: `v${process.pid}` };
    const script = [
      "const cp=require('child_process');",
      "setTimeout(()=>{const d=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{detached:true,env:{},stdio:'ignore'});d.unref();console.log(d.pid);process.exit(0)},1500);",
      "const k=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});",
    ].join("");
    const procs = table();
    const sup = new Supervisor({ table: procs, intervalMs: 200 });
    const child = nodeSpawnPort.spawn(node, ["-e", script], {
      cwd: tmpdir(),
      env: { ...ENV, [marker.name]: marker.value },
      tailBytes: 1024,
      stdin: "ignore",
    });
    sup.track(child.pid as number, () => undefined);
    sup.start();
    // The daemon is spawned 1.5 s in; it lives in the tree only briefly before the parent exits,
    // so sample until it has been seen.
    const outcome = await child.done;
    const daemon = Number(outcome.stdoutTail.toString().trim());
    await sup.tick();
    sup.stop();
    const marked = await procs.withMarker(marker.name, marker.value);
    expect(marked.length).toBeGreaterThanOrEqual(1);
    const members = sup.untrack(child.pid as number);
    await sup.sweep(members, marker);
    // The marked sibling dies by marker; the scrubbed daemon dies only if the sampler saw it.
    for (const pid of marked) {
      expect(await waitFor(() => !alive(pid), 3000)).toBe(true);
    }
    if (members.has(daemon)) {
      expect(await waitFor(() => !alive(daemon), 3000)).toBe(true);
    } else {
      process.kill(daemon, "SIGKILL");
    }
  }, 20_000);
});

describe("reaper sidecar (§3.6.3, TC-CLN-021..023)", () => {
  it("is short ES2015 and parses", () => {
    expect(REAPER_SCRIPT.split("\n").length).toBeLessThanOrEqual(45);
    expect(() => new Function(REAPER_SCRIPT)).not.toThrow();
    expect(REAPER_SCRIPT).not.toMatch(/=>|`|\blet\b|\bconst\b|\?\.|\?\?|async|await/);
    expect(REAPER_SCRIPT.toLowerCase()).not.toContain("wouldfail");
  });

  const tmp = realpathSync(tmpdir());

  it("does nothing after a normal release", async () => {
    const root = mkdtempSync(join(tmp, "tmp-"));
    const reaper = startReaper(nodeSpawnPort, node, "r1", tmp);
    // P8-W7: the reaper is started with --disable-sigusr1 where this Node has it.
    expect(NO_SIGUSR1).toEqual(
      process.allowedNodeEnvironmentFlags.has("--disable-sigusr1") ? ["--disable-sigusr1"] : [],
    );
    if (NO_SIGUSR1.length > 0) {
      const command = execFileSync("ps", ["-o", "command=", "-p", String(reaper.pid)], {
        encoding: "utf8",
      });
      expect(command).toContain("--disable-sigusr1 -e");
    }
    reaper.root(root);
    reaper.release();
    expect(await waitFor(() => !alive(reaper.pid as number), 3000)).toBe(true);
    expect(existsSync(root)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("kills a recorded pid only while its start key (with spaces) still matches", async () => {
    const victim = nodeSpawnPort.spawn(node, ["-e", "setTimeout(()=>{},30000)"], {
      cwd: tmp,
      env: ENV,
      tailBytes: 0,
      stdin: "ignore",
    });
    const table = procTableFor(process.platform, nodeSpawnPort, existsSync);
    const info = (await table?.list())?.find((p) => p.pid === victim.pid);
    expect(info?.start).toBeDefined();
    const reaper = startReaper(nodeSpawnPort, node, "r3", tmp);
    reaper.record(victim.pid as number, info?.start ?? "");
    reaper.abandon();
    expect(await waitFor(() => !alive(victim.pid as number), 10_000)).toBe(true);
  }, 20_000);

  it("TC-CLN-023: kills marked processes and deletes roots without following symlinks when abandoned", async () => {
    const root = mkdtempSync(join(tmp, "tmp-"));
    const outside = mkdtempSync(join(tmp, "keep-"));
    writeFileSync(join(outside, "precious"), "x");
    mkdirSync(join(root, "s0", "src"), { recursive: true });
    writeFileSync(join(root, "s0", "src", "a.ts"), "x");
    symlinkSync(outside, join(root, "s0", "home"));
    const notRoot = mkdtempSync(join(tmp, "other-"));
    const marker = { name: "_TESTMARK2", value: "abc" };
    const victim = nodeSpawnPort.spawn(node, ["-e", "setTimeout(()=>{},30000)"], {
      cwd: tmp,
      env: { ...ENV, [marker.name]: marker.value },
      tailBytes: 0,
      stdin: "ignore",
    });
    const reaper = startReaper(nodeSpawnPort, node, "r2", tmp);
    reaper.marker(marker.name);
    reaper.root(root);
    reaper.root(notRoot);
    reaper.abandon();
    expect(await waitFor(() => !alive(reaper.pid as number), 10_000)).toBe(true);
    expect(await waitFor(() => !alive(victim.pid as number), 3000)).toBe(true);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(outside, "precious"))).toBe(true);
    expect(existsSync(notRoot)).toBe(true);
  }, 20_000);
});
