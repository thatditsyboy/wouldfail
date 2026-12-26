/**
 * Memory the run may use for `concurrency: auto` (02 §2.7, SEC-35, premortem m3). `os.freemem()`
 * counts only never-used pages: on macOS it is often a few hundred MiB on a machine with gigabytes
 * reclaimable, which would pin every run to one worker. Linux reads `MemAvailable`; macOS reads
 * the kernel's free-memory percentage (`kern.memorystatus_level`, the figure `memory_pressure`
 * prints) through `sysctl` by absolute path. Anything unreadable falls back to `os.freemem()`.
 */
import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import type { SpawnPort } from "../core/ports.ts";
import { capture } from "./spawn.ts";

/** `MemAvailable` from `/proc/meminfo`, in bytes. */
export function parseMemAvailable(text: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text);
  return match === null ? null : Number(match[1]) * 1024;
}

export async function availableMemory(platform: NodeJS.Platform, port: SpawnPort): Promise<number> {
  if (platform === "linux") {
    try {
      return parseMemAvailable(readFileSync("/proc/meminfo", "utf8")) ?? freemem();
    } catch {
      return freemem();
    }
  }
  if (platform === "darwin") {
    const result = await capture(port, "/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin:/usr/sbin" },
      timeoutMs: 5000,
    });
    const percent = Number(result.stdout.toString("utf8").trim());
    if (result.status === 0 && Number.isFinite(percent) && percent > 0 && percent <= 100) {
      return Math.max(freemem(), Math.floor((totalmem() * percent) / 100));
    }
  }
  return freemem();
}
