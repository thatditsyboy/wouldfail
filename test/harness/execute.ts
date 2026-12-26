/**
 * Runs scope, plan and execution in-process on a fixture repo (no build), for engine tests.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { flagLayer } from "../../src/config/flags.ts";
import { type ExecutionFlags, executeChange, executionSettings } from "../../src/core/execute.ts";
import { nodeTreeFs, systemClock } from "../../src/core/fs-port.ts";
import { type Logger, silentLogger } from "../../src/core/log.ts";
import { analyzeScope, loadGenerators, planChange } from "../../src/core/pipeline.ts";
import type { ExecutionSummary } from "../../src/core/run-types.ts";
import type { ChangePlan } from "../../src/mutate/change.ts";
import type { ExecutionControl } from "../../src/runners/run-context.ts";

export interface EngineRun {
  readonly summary: ExecutionSummary;
  readonly change: ChangePlan;
  /** Mutant id → `file:line operator status/reason`. */
  readonly table: string[];
}

export interface EngineOptions {
  readonly range?: string | null;
  readonly context?: "cli" | "hook" | "action";
  readonly flags?: Record<string, string | boolean | readonly string[]>;
  readonly exec?: Partial<ExecutionFlags>;
  readonly budgetMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly control?: ExecutionControl;
  readonly fault?: "touch-user-tree" | null;
  /** Defaults to a silent logger. */
  readonly logger?: Logger;
  /** The run's random source (CSPRNG by default); a seeded one makes canary draws repeatable. */
  readonly random?: (size: number) => Buffer;
}

export async function runEngine(cwd: string, options: EngineOptions = {}): Promise<EngineRun> {
  const env = options.env ?? { PATH: process.env["PATH"], HOME: process.env["HOME"] };
  const logger = options.logger ?? silentLogger();
  const context = options.context ?? "cli";
  const analysis = analyzeScope(
    {
      cwd,
      range: options.range ?? null,
      context,
      flags: flagLayer(options.flags ?? {}),
      configPath: null,
      policyFrom: null,
      noStrictBaseline: options.exec?.noStrictBaseline ?? false,
    },
    { fs: nodeTreeFs, logger, env },
  );
  const change = planChange(analysis, await loadGenerators(analysis));
  const settings = executionSettings(analysis, context, {
    noStrictBaseline: false,
    noBail: false,
    keepSandbox: false,
    isolateHome: null,
    ...options.exec,
  });
  const summary = await executeChange(
    {
      analysis,
      context,
      change,
      settings,
      deadline: systemClock.monotonic() + (options.budgetMs ?? 300_000),
    },
    {
      fs: nodeTreeFs,
      logger,
      env,
      tmp: realpathSync(tmpdir()),
      monotonic: systemClock.monotonic,
      ...(options.control === undefined ? {} : { control: options.control }),
      ...(options.fault === undefined ? {} : { fault: options.fault }),
      ...(options.random === undefined ? {} : { random: options.random }),
    },
  );
  const table = change.plan.mutants
    .filter((m) => summary.mutants.has(m.id))
    .map((m) => {
      const e = summary.mutants.get(m.id);
      return `${m.file}:${m.line} ${m.operator} ${e?.status}/${e?.statusReason ?? "-"}`;
    });
  return { summary, change, table };
}

/**
 * A repeatable random source for a test: SHA-256 of `seed` and a counter, so every draw differs
 * (run names, markers, padding) but the same seed gives the same run.
 */
export function seededRandom(seed: string): (size: number) => Buffer {
  let counter = 0;
  return (size) => {
    const out: Buffer[] = [];
    let have = 0;
    while (have < size) {
      const block = createHash("sha256").update(`${seed}:${counter++}`).digest();
      out.push(block);
      have += block.length;
    }
    return Buffer.concat(out).subarray(0, size);
  };
}
