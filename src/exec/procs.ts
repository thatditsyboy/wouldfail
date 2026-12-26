/**
 * The process table (SEC-31, SEC-33, premortem M3, M8). Linux reads `/proc`; macOS runs `ps`
 * (resolved from a fixed list of absolute paths, never from PATH, R-PM3). Each entry carries a
 * start key, so a recorded pid is only ever signalled while it is still the same process.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { SpawnPort } from "../core/ports.ts";
import { capture } from "./spawn.ts";

export interface ProcInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** Resident memory in bytes. */
  readonly rss: number;
  /** Distinguishes a process from a later one that reuses its pid. */
  readonly start: string;
  /** Session id where the platform reports it (Linux `/proc`); absent from macOS `ps`. */
  readonly sid?: number;
}

export interface ProcTable {
  /** Every process visible to this user. */
  list(): Promise<readonly ProcInfo[]>;
  /**
   * Pids whose environment holds the run marker: `name=value` exactly, or `name=<anything>` when
   * `value` is null (every tree of the run).
   */
  withMarker(name: string, value: string | null): Promise<readonly number[]>;
}

const PS_PATHS = ["/bin/ps", "/usr/bin/ps"];

function readText(path: string): string | null {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return null;
  }
}

const PAGE = 4096;

/** Parses `/proc/<pid>/stat`; the command name may hold spaces and parentheses. */
export function parseProcStat(text: string): ProcInfo | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) {
    return null;
  }
  const pid = Number(text.slice(0, open).trim());
  const rest = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const ppid = Number(rest[1]);
  const pgid = Number(rest[2]);
  const sid = Number(rest[3]);
  const start = rest[19];
  const rssPages = Number(rest[21]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid) || start === undefined) {
    return null;
  }
  const rss = Number.isFinite(rssPages) ? rssPages * PAGE : 0;
  return { pid, ppid, pgid, rss, start, ...(Number.isInteger(sid) ? { sid } : {}) };
}

/** Parses `ps -axww -o pid=,ppid=,pgid=,rss=,lstart=` (rss in KiB; lstart is the rest). */
export function parsePs(text: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match === null) {
      continue;
    }
    out.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      rss: Number(match[4]) * 1024,
      start: match[5] ?? "",
    });
  }
  return out;
}

/**
 * Pids from `ps -axww -E -o pid=,command=` lines that carry the marker as a whole word: `prefix`
 * is `NAME=value` (exact) or `NAME=` (any value, `exact` false).
 */
export function parsePsMarker(text: string, prefix: string, exact: boolean): number[] {
  const out: number[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const body = match[2] ?? "";
    let at = body.indexOf(prefix);
    while (at >= 0) {
      const after = body.slice(at + prefix.length);
      if (body[at - 1] === " " && (!exact || /^(\s|$)/.test(after))) {
        out.push(Number(match[1]));
        break;
      }
      at = body.indexOf(prefix, at + 1);
    }
  }
  return out;
}

/** True when a NUL-separated environment block carries the marker. */
export function environHasMarker(environ: string, name: string, value: string | null): boolean {
  const entries = environ.split("\0");
  return value === null
    ? entries.some((entry) => entry.startsWith(`${name}=`))
    : entries.includes(`${name}=${value}`);
}

/** Linux: `/proc`. */
export function linuxProcTable(root = "/proc"): ProcTable {
  const pids = () => {
    try {
      return readdirSync(root).filter((name) => /^\d+$/.test(name));
    } catch {
      return [];
    }
  };
  return {
    async list() {
      const out: ProcInfo[] = [];
      for (const pid of pids()) {
        const text = readText(`${root}/${pid}/stat`);
        const info = text === null ? null : parseProcStat(text);
        if (info !== null) {
          out.push(info);
        }
      }
      return out;
    },
    async withMarker(name, value) {
      return pids()
        .filter((pid) => environHasMarker(readText(`${root}/${pid}/environ`) ?? "", name, value))
        .map(Number);
    },
  };
}

/**
 * macOS: `ps`. Platform binaries under SIP (`/bin/sleep`) do not show their environment, so the
 * marker scan misses them; the sampler's recorded pids and the group kill cover those (M3).
 */
export function psProcTable(port: SpawnPort, psPath: string): ProcTable {
  const run = async (args: readonly string[]) => {
    const result = await capture(port, psPath, args, {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeoutMs: 10_000,
    });
    return result.status === 0 ? result.stdout.toString("latin1") : "";
  };
  return {
    async list() {
      return parsePs(await run(["-axww", "-o", "pid=,ppid=,pgid=,rss=,lstart="]));
    },
    async withMarker(name, value) {
      const text = await run(["-axww", "-E", "-o", "pid=,command="]);
      return parsePsMarker(text, `${name}=${value ?? ""}`, value !== null);
    },
  };
}

/**
 * The table for this platform, or null when neither `/proc` nor `ps` is usable. `psPath` is the
 * Action's trusted `ps` (R-PM3); `null` there means none qualified, so no `ps` is run at all.
 */
export function procTableFor(
  platform: NodeJS.Platform,
  port: SpawnPort,
  exists: (path: string) => boolean,
  psPath?: string | null,
): ProcTable | null {
  if (platform === "linux" && exists("/proc/self/stat")) {
    return linuxProcTable();
  }
  const ps = psPath === undefined ? PS_PATHS.find(exists) : (psPath ?? undefined);
  return ps === undefined ? null : psProcTable(port, ps);
}

/**
 * Every process in the trees rooted at `roots` (pids that are also their group ids): members of
 * those groups and every descendant by parent pid, whatever group or session it moved to.
 */
export function treeOf(table: readonly ProcInfo[], roots: ReadonlySet<number>): ProcInfo[] {
  const children = new Map<number, ProcInfo[]>();
  for (const info of table) {
    const list = children.get(info.ppid) ?? [];
    list.push(info);
    children.set(info.ppid, list);
  }
  const seen = new Map<number, ProcInfo>();
  const queue = table.filter((info) => roots.has(info.pid) || roots.has(info.pgid));
  while (queue.length > 0) {
    const info = queue.pop() as ProcInfo;
    if (seen.has(info.pid)) {
      continue;
    }
    seen.set(info.pid, info);
    queue.push(...(children.get(info.pid) ?? []));
  }
  return [...seen.values()];
}
