/**
 * Hook harness: fixture repositories with an `origin` default ref (OQ-07: hook fixtures get a
 * remote-tracking default by default), and in-process Stops through `runHook` with the real
 * engine, counting engine loads so a test can tell the fast path from the engine path.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { Harness } from "../../src/hook/argv.ts";
import type { EngineInput, EngineResult } from "../../src/hook/engine.ts";
import { blocks } from "../../src/hook/engine.ts";
import { renderHookMessage } from "../../src/hook/message.ts";
import { type HookResult, runHook } from "../../src/hook/run.ts";
import type { HookState } from "../../src/hook/state.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "./fixture-repo.ts";

/** Remote-tracking default refs without a remote: `origin/main` and `origin/HEAD` → it. */
export const ORIGIN_SETUP =
  "git update-ref refs/remotes/origin/main main && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main";

export function hookRepo(spec: FixtureSpec & { readonly remote?: boolean }): FixtureRepo {
  const { remote = true, ...rest } = spec;
  const setup = [remote ? ORIGIN_SETUP : null, rest.setup ?? null].filter((s) => s !== null);
  return createFixtureRepo({ ...rest, ...(setup.length === 0 ? {} : { setup: setup.join("\n") }) });
}

export interface StopOptions {
  readonly harness?: Harness;
  readonly argv?: readonly string[];
  readonly payload?: Record<string, unknown>;
  readonly raw?: Buffer;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly session?: string;
  readonly stopHookActive?: boolean;
  /**
   * A recorded engine result in place of the real engine (the recorded H suite): the hook's
   * own logic (input, base, policy, state, rounds, envelope) still runs for real.
   */
  readonly engine?: (input: EngineInput) => EngineResult | Promise<EngineResult>;
}

export interface Stop extends HookResult {
  readonly engineLoads: number;
  readonly log: string;
}

export async function stop(repo: FixtureRepo, options: StopOptions = {}): Promise<Stop> {
  const harness = options.harness ?? "claude";
  const payload = {
    session_id: options.session ?? "s-1",
    cwd: repo.dir,
    hook_event_name: "Stop",
    stop_hook_active: options.stopHookActive ?? false,
    ...options.payload,
  };
  let engineLoads = 0;
  let log = "";
  const result = await runHook({
    argv: options.argv ?? ["hook", harness],
    stdin: async () => options.raw ?? Buffer.from(JSON.stringify(payload)),
    env: options.env ?? { PATH: process.env["PATH"], HOME: repo.home },
    now: () => Date.now(),
    monotonic: () => performance.now(),
    pid: process.pid,
    stderr: (text) => {
      log += text;
    },
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error: unknown) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    loadEngine: () => {
      engineLoads++;
      const stub = options.engine;
      return stub === undefined
        ? import("../../src/hook/engine.ts")
        : Promise.resolve({
            runEngine: async (input: EngineInput) => stub(input),
            renderHookMessage,
            blocks,
          });
    },
  });
  return { ...result, engineLoads, log };
}

export const stateDirOf = (repo: FixtureRepo) => join(repo.dir, ".git", "wouldfail");

export function readHookState(repo: FixtureRepo): HookState {
  return JSON.parse(readFileSync(join(stateDirOf(repo), "hook-state.json"), "utf8")) as HookState;
}

export function readLastReport(repo: FixtureRepo): ReportV1 {
  return JSON.parse(readFileSync(join(stateDirOf(repo), "last-report.json"), "utf8")) as ReportV1;
}

/** Every file under the repo except `.git/wouldfail/`, with size and mtime (TC-HK-034). */
export function treeSnapshot(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, prefix)).sort()) {
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    if (rel === ".git/wouldfail" || rel === "node_modules") {
      continue;
    }
    const stat = lstatSync(join(dir, rel));
    if (stat.isDirectory()) {
      out.push(...treeSnapshot(dir, rel));
    } else {
      out.push(`${rel} ${stat.size} ${stat.mtimeMs}`);
    }
  }
  return out;
}

/** The single JSON document on a Claude stdout. */
export interface HookJson {
  readonly decision?: string;
  readonly reason?: string;
  readonly systemMessage?: string;
}

export function stdoutJson(result: Stop): HookJson {
  return JSON.parse(result.stdout) as HookJson;
}
