import { describe, expect, it } from "vitest";
import { CACHE_RECORD_LOST } from "../../../src/core/cache-record.ts";
import {
  environHasMarker,
  type ProcInfo,
  type ProcTable,
  parseProcStat,
  parsePs,
  parsePsMarker,
  treeOf,
} from "../../../src/exec/procs.ts";
import { CUT_NOTE, Tail } from "../../../src/exec/spawn.ts";
import { killGroupWithGrace, MEMORY_CAP, Supervisor } from "../../../src/exec/supervisor.ts";

describe("Tail (SEC-36)", () => {
  it("keeps only the last bytes and counts everything", () => {
    const tail = new Tail(8);
    for (const chunk of ["abc", "defgh", "ijklmnopq\nrstu", "vw"]) {
      tail.push(Buffer.from(chunk));
    }
    // The cut leaves "pq\nrstuvw"; the partial first line goes (TC-SEC-124).
    expect(tail.bytes().toString()).toBe("rstuvw");
    expect(tail.total).toBe(24);
    const whole = new Tail(8);
    whole.push(Buffer.from("abc\nde"));
    expect(whole.bytes().toString()).toBe("abc\nde");
    const none = new Tail(0);
    none.push(Buffer.from("xyz"));
    expect(none.bytes().length).toBe(0);
    expect(none.total).toBe(3);
  });

  it("TC-SEC-124 a token the cut splits never survives as a half", () => {
    const token = `ghp_${"Z".repeat(36)}`;
    const tail = new Tail(30);
    tail.push(Buffer.from(`line one\ntoken: ${token}\nlast line\n`));
    // The kept bytes start inside the token; that partial line is dropped, not redacted badly.
    expect(tail.bytes().toString()).toBe("last line\n");
    expect(tail.bytes().toString()).not.toContain("ZZZZ");
  });
});

describe("Tail with no complete line left", () => {
  it("shows a fixed note, never a piece of the cut text", () => {
    const tail = new Tail(64);
    tail.push(Buffer.alloc(1000, 0x61));
    expect(tail.bytes()).toEqual(CUT_NOTE);
    expect(tail.total).toBe(1000);
    const tiny = new Tail(5);
    tiny.push(Buffer.alloc(100, 0x61));
    expect(tiny.bytes().length).toBeLessThanOrEqual(5);
    expect(tiny.bytes().toString()).not.toContain("a");
  });
});

describe("Tail lost-record flag (WF-E331)", () => {
  it("sees the line split across chunks, after a contention marker, and once the tail dropped it", () => {
    const tail = new Tail(8);
    tail.push(Buffer.from("EMFILE: too many open files\n"));
    tail.push(Buffer.from(CACHE_RECORD_LOST.slice(0, 20)));
    expect(tail.cacheRecordLost).toBe(false);
    tail.push(Buffer.from(`${CACHE_RECORD_LOST.slice(20)}\n`));
    tail.push(Buffer.alloc(100_000, "x"));
    expect(tail.cacheRecordLost).toBe(true);
    expect(tail.bytes().toString()).not.toContain("record");
  });
});

describe("Tail contention flag (M-08, tail-contention)", () => {
  const filler = (n: number) => Buffer.alloc(n, 0x61);
  it("sees a marker in the cut partial line the tail drops", () => {
    const tail = new Tail(20);
    tail.push(Buffer.from(`${"x".repeat(30)} EADDRINUSE ${"y".repeat(5)}\nlast\n`));
    expect(tail.bytes().toString()).toBe("last\n");
    expect(tail.contention).toBe(true);
  });
  it("sees a marker early in output that is long gone from the tail", () => {
    const tail = new Tail(64);
    tail.push(Buffer.from("error: database is locked\n"));
    for (let i = 0; i < 100; i++) {
      tail.push(filler(4096));
    }
    expect(tail.bytes().toString()).not.toContain("locked");
    expect(tail.contention).toBe(true);
  });
  it("sees a marker split across two chunks", () => {
    const tail = new Tail(1024);
    tail.push(Buffer.from("listen EADDR"));
    tail.push(Buffer.from("INUSE :::3000\n"));
    expect(tail.contention).toBe(true);
    const locked = new Tail(1024);
    for (const part of ["data", "base is lo", "cked"]) {
      locked.push(Buffer.from(part));
    }
    expect(locked.contention).toBe(true);
  });
  it("stays false on ordinary output", () => {
    const tail = new Tail(16);
    tail.push(Buffer.from("AssertionError: expected 1 to be 2\n"));
    tail.push(filler(1000));
    expect(tail.contention).toBe(false);
  });
});

describe("process table parsing", () => {
  it("parses /proc/<pid>/stat with spaces and parentheses in the name", () => {
    const rest = Array.from({ length: 30 }, (_, i) => String(i));
    rest[1] = "77";
    rest[2] = "77";
    rest[19] = "123456";
    rest[21] = "10";
    const info = parseProcStat(`4242 (we (ird) name) ${rest.join(" ")}`);
    expect(info).toEqual({ pid: 4242, ppid: 77, pgid: 77, rss: 40960, start: "123456", sid: 3 });
    expect(parseProcStat("garbage")).toBeNull();
  });

  it("parses ps output with lstart", () => {
    const text =
      "    1     0     1  12352 Fri Nov 13 00:24:13 2026    \n  542 1 542 10 Fri Nov 13 00:25:29 2026\nbad\n";
    expect(parsePs(text)).toEqual([
      { pid: 1, ppid: 0, pgid: 1, rss: 12352 * 1024, start: "Fri Nov 13 00:24:13 2026" },
      { pid: 542, ppid: 1, pgid: 542, rss: 10240, start: "Fri Nov 13 00:25:29 2026" },
    ]);
  });

  it("finds the marker as a whole env entry only", () => {
    const text = [
      "  10 node x.js PATH=/bin _ABC=f00 HOME=/h",
      "  11 node y.js PATH=/bin _ABC=f001",
      "  12 node z.js X_ABC=f00",
      "  13 node w.js _ABC=beef",
    ].join("\n");
    expect(parsePsMarker(text, "_ABC=f00", true)).toEqual([10]);
    expect(parsePsMarker(text, "_ABC=", false)).toEqual([10, 11, 13]);
    expect(environHasMarker("A=1\0_ABC=f00\0", "_ABC", "f00")).toBe(true);
    expect(environHasMarker("A=1\0_ABC=f001\0", "_ABC", "f00")).toBe(false);
    expect(environHasMarker("A=1\0_ABC=f001\0", "_ABC", null)).toBe(true);
  });

  it("treeOf follows groups and parent links, not unrelated processes", () => {
    const p = (pid: number, ppid: number, pgid: number): ProcInfo => ({
      pid,
      ppid,
      pgid,
      rss: 1,
      start: `s${pid}`,
    });
    const table = [
      p(100, 1, 100),
      p(101, 100, 100),
      p(102, 101, 102),
      p(103, 1, 100),
      p(200, 1, 200),
    ];
    const tree = treeOf(table, new Set([100]))
      .map((i) => i.pid)
      .sort();
    expect(tree).toEqual([100, 101, 102, 103]);
  });
});

function fakeTable(rows: () => ProcInfo[], marked: number[] = []): ProcTable {
  return {
    list: async () => rows(),
    withMarker: async () => marked,
  };
}

describe("Supervisor (SEC-33, premortem M3, M8, m4)", () => {
  it("records every pid a tree held and kills only the same processes later", async () => {
    let rows: ProcInfo[] = [
      { pid: 500, ppid: 1, pgid: 500, rss: 10, start: "a" },
      { pid: 501, ppid: 500, pgid: 777, rss: 10, start: "b" },
    ];
    const killed: Array<[number, string]> = [];
    const recorded: number[] = [];
    const sup = new Supervisor({
      table: fakeTable(() => rows),
      kill: (pid, signal) => killed.push([pid, signal]),
      onRecord: (pid) => recorded.push(pid),
    });
    sup.track(500, () => undefined);
    await sup.tick();
    expect(recorded).toEqual([500, 501]);
    // 501 detached (new parent, new group); 500 exited and its pid was reused.
    rows = [
      { pid: 501, ppid: 1, pgid: 777, rss: 10, start: "b" },
      { pid: 500, ppid: 1, pgid: 500, rss: 10, start: "reused" },
    ];
    const members = sup.untrack(500);
    await sup.sweep(members, null);
    expect(killed).toEqual([[501, "SIGKILL"]]);
  });

  it("trips the memory and process caps once, never through RLIMIT_NPROC", async () => {
    const big: ProcInfo[] = [{ pid: 9, ppid: 1, pgid: 9, rss: MEMORY_CAP + 1, start: "x" }];
    const many: ProcInfo[] = Array.from({ length: 600 }, (_, i) => ({
      pid: 1000 + i,
      ppid: i === 0 ? 1 : 1000,
      pgid: 1000,
      rss: 1,
      start: "y",
    }));
    const reasons: string[] = [];
    const sup = new Supervisor({ table: fakeTable(() => [...big, ...many]) });
    sup.track(9, (r) => reasons.push(r));
    sup.track(1000, (r) => reasons.push(r));
    await sup.tick();
    await sup.tick();
    expect(reasons.sort()).toEqual(["memory", "processes"]);
  });

  it("review M2: the sweep also takes the run's session and orphans of the run's groups", async () => {
    const killed: number[] = [];
    const rows = [
      { pid: process.pid, ppid: 1, pgid: 10, rss: 1, start: "self" },
      // A daemon still in the runner's session (Linux reports sid).
      { pid: 50, ppid: 1, pgid: 50, rss: 1, start: "a", sid: 900 },
      // An orphan in a group the tree used.
      { pid: 60, ppid: 1, pgid: 41, rss: 1, start: "b" },
      // Same group but still parented: not an orphan, left alone.
      { pid: 70, ppid: 5, pgid: 41, rss: 1, start: "c" },
      // An orphan in wouldfail's own group: never.
      { pid: 80, ppid: 1, pgid: 10, rss: 1, start: "d" },
      // Unrelated.
      { pid: 90, ppid: 1, pgid: 90, rss: 1, start: "e", sid: 90 },
    ];
    const sup = new Supervisor({ table: fakeTable(() => rows), kill: (pid) => killed.push(pid) });
    await sup.sweep(new Map(), null, new Set(), {
      sessions: new Set([900]),
      groups: new Set([41, 10]),
    });
    expect(killed.sort((a, b) => a - b)).toEqual([50, 60]);
  });

  it("reports low disk once (m4)", async () => {
    const low: number[] = [];
    const sup = new Supervisor({
      table: fakeTable(() => []),
      freeDisk: () => 1024,
      onDiskLow: (free) => low.push(free),
    });
    await sup.tick();
    await sup.tick();
    expect(low).toEqual([1024]);
  });

  it("the marker sweep never signals itself or an excluded pid", async () => {
    const killed: number[] = [];
    const sup = new Supervisor({
      table: fakeTable(() => [], [process.pid, 4, 5]),
      kill: (pid) => killed.push(pid),
    });
    await sup.sweep(new Map(), { name: "_X", value: null }, new Set([5]));
    expect(killed).toEqual([4]);
  });

  it("starts and stops its timer without keeping the process alive", () => {
    const sup = new Supervisor({ table: fakeTable(() => []), intervalMs: 5 });
    sup.start();
    sup.start();
    sup.stop();
    sup.stop();
  });
});

describe("kill sequence (SEC-31, R-PM6)", () => {
  it("SIGTERM, grace, then SIGKILL when the group outlives the grace", async () => {
    const signals: string[] = [];
    await killGroupWithGrace(
      { killGroup: (s) => signals.push(s) },
      new Promise(() => undefined),
      20,
    );
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("no grace on a signal to wouldfail itself", async () => {
    const signals: string[] = [];
    await killGroupWithGrace({ killGroup: (s) => signals.push(s) }, Promise.resolve(), 0);
    expect(signals).toEqual(["SIGKILL"]);
  });

  it("still sweeps the group with SIGKILL when the leader exits in the grace", async () => {
    const signals: string[] = [];
    await killGroupWithGrace({ killGroup: (s) => signals.push(s) }, Promise.resolve(), 1000);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});
