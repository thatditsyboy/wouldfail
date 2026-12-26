/**
 * Setting up one execution: package jobs and their runners, error class by cause (R-PM4), the
 * child environment (SEC-40, SEC-24), the seed with its cap (02 §2.5 step 6) and the run context.
 */
import { WouldfailError } from "../core/errors.ts";
import { redactingLogger } from "../core/log.ts";
import type { MutantRecord } from "../core/mutant-types.ts";
import type { ExecutionError } from "../core/run-types.ts";
import { testSeedCap } from "../core/test-faults.ts";
import { buildChildEnv, randomEnvName } from "../env/allowlist.ts";
import { createRedactor, secretValuesOf } from "../env/redact.ts";
import type { Supervisor } from "../exec/supervisor.ts";
import { pythonPackageRoot } from "../lang/py/project.ts";
import { MAX_SEED_FILES, SeedTooLarge } from "../sandbox/seed.ts";
import { type RunSpace, type Sandbox, seedSandbox } from "../sandbox/space.ts";
import { chooseRunner, nodeFromPath, packageOf, resolveRunner, signalsIn } from "./detect.ts";
import { JEST_SEQUENCER } from "./js-argv.ts";
import {
  type ExecuteDeps,
  type ExecuteInput,
  type ExecutionControl,
  type Job,
  type Run,
  stop,
} from "./run-context.ts";

/** R-PM4: files whose change makes a runner error the change's fault. */
const RUNNER_INPUTS = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  // Python (02 §2.7): the interpreter pin and the files that install pytest.
  ".python-version",
  "pyproject.toml",
  "requirements.txt",
  "requirements-dev.txt",
  "poetry.lock",
  "uv.lock",
  "Pipfile",
  "Pipfile.lock",
  "setup.cfg",
];

/** The changed file that makes a runner error the change's fault, if any. */
export function runnerCause(changed: readonly string[]): string | null {
  return (
    changed.find((path) => RUNNER_INPUTS.includes(path.slice(path.lastIndexOf("/") + 1))) ?? null
  );
}

/** A thrown WouldfailError as an execution error, with its class following its cause (R-PM4). */
export function failureFromError(error: WouldfailError, cause: string | null): ExecutionError {
  const caused = cause !== null && ["WF-E303", "WF-E304", "WF-E305"].includes(error.code);
  const base = error.errorClass;
  const errorClass =
    caused || base === "repo" ? "repo" : base === "internal" ? "internal" : "environment";
  const finding: ExecutionError["finding"] = caused
    ? {
        rule: "T08",
        subRule: "unmeasurable",
        severity: "error",
        file: cause,
        message: `this change to ${cause} leaves the test runner unusable, so the change cannot be measured`,
      }
    : null;
  return {
    code: error.code,
    message: error.message,
    hint: error.hint,
    errorClass,
    details: [],
    finding,
  };
}

/** Python jobs: one per package root (`pythonPackageRoot`), with that root's reserve. */
function pythonJobs(
  input: ExecuteInput,
  mutants: ReadonlyMap<string, readonly MutantRecord[]>,
  reserves: ReadonlyMap<string, readonly MutantRecord[]>,
): (cmd: string | null) => Job[] {
  const python = input.python;
  if (mutants.size > 0 && python === undefined) {
    throw new WouldfailError(
      "WF-E401",
      "internal error: Python mutants reached the engine without Python",
    );
  }
  const pytest =
    python === undefined ? undefined : { python: python.environment.python, run: python };
  return (cmd) =>
    pytest === undefined
      ? []
      : [...mutants.keys()].sort().map((pkg) => ({
          pkg: cmd === null ? pkg : "",
          resolved: null,
          cmd,
          mutants: mutants.get(pkg) ?? [],
          reserve: reserves.get(pkg) ?? [],
          pytest,
        }));
}

/**
 * Dispatched mutants and escalation candidates (PR-3A-12) by package: JS/TS by `packageOf`
 * (one package in `--cmd` mode), Python by `pythonPackageRoot`.
 */
function groupByPackage(input: ExecuteInput, deps: ExecuteDeps) {
  const exists = (rel: string) =>
    deps.fs.lstat(rel === "" ? input.repo : `${input.repo}/${rel}`) !== null;
  const js = {
    mutants: new Map<string, MutantRecord[]>(),
    reserve: new Map<string, MutantRecord[]>(),
  };
  const py = {
    mutants: new Map<string, MutantRecord[]>(),
    reserve: new Map<string, MutantRecord[]>(),
  };
  const add = (into: Map<string, MutantRecord[]>, pkg: string, m: MutantRecord) =>
    into.set(pkg, [...(into.get(pkg) ?? []), m]);
  const byId = new Map(input.mutants.map((m) => [m.id, m]));
  const dispatched = input.dispatch.flatMap((id) => byId.get(id) ?? []);
  for (const [records, key] of [
    [dispatched, "mutants"],
    [input.escalation?.reserve ?? [], "reserve"],
  ] as const) {
    for (const m of records) {
      if (/\.py$/.test(m.file)) {
        add(py[key], pythonPackageRoot(m.file, exists), m);
      } else {
        const cmdReserve = key === "reserve" && input.settings.cmd !== null;
        add(js[key], cmdReserve ? "" : packageOf(deps.fs, input.repo, m.file), m);
      }
    }
  }
  return { js, py };
}

/** Groups the dispatched mutants by owning package and resolves each package's runner. */
export function jobsFor(input: ExecuteInput, deps: ExecuteDeps): Job[] {
  const { js, py } = groupByPackage(input, deps);
  const pyJobs = pythonJobs(input, py.mutants, py.reserve);
  if (input.settings.cmd !== null) {
    // FR-26: one job over every dispatched mutant, run from the repo root (Python apart: its
    // mutated files carry no JS load marker).
    const all = [...js.mutants.keys()].sort().flatMap((pkg) => js.mutants.get(pkg) ?? []);
    const reserve = js.reserve.get("") ?? [];
    const cmdJob = { pkg: "", resolved: null, cmd: input.settings.cmd, mutants: all, reserve };
    return [...(all.length === 0 ? [] : [cmdJob]), ...pyJobs(input.settings.cmd)];
  }
  const jsJobs = [...js.mutants.keys()].sort().map((pkg) => {
    const abs = pkg === "" ? input.repo : `${input.repo}/${pkg}`;
    const label = pkg === "" ? "the repository root" : pkg;
    const runner = chooseRunner(signalsIn(deps.fs, abs), input.settings.runner, label);
    if (runner === null) {
      throw new WouldfailError(
        "WF-E303",
        `no test runner found for ${label} (looked for vitest and jest)`,
        'set `"runner"` in wouldfail.config.json, or `"cmd"` with the command that runs the tests',
      );
    }
    const resolved = resolveRunner(deps.fs, abs, runner);
    const reserve = js.reserve.get(pkg) ?? [];
    return { pkg, resolved, cmd: null, mutants: js.mutants.get(pkg) ?? [], reserve };
  });
  return [...jsJobs, ...pyJobs(null)];
}

/**
 * P7-21: where the change added the files that count toward the seed cap (added files in the
 * copy; modified ones were there at base already): the deepest directory
 * holding all of them, or, when that is the repository root, the top-level directory with the
 * most of them. Null when the change added none (the finding then names the root).
 */
export function addedPlace(
  changed: readonly string[],
  seeded: readonly string[],
): { readonly dir: string; readonly count: number } | null {
  const inSeed = new Set(seeded);
  const added = changed.filter((p) => inSeed.has(p));
  const dirs = added.map((p) => p.split("/").slice(0, -1));
  const first = dirs[0];
  if (first === undefined) {
    return null;
  }
  let common = first;
  for (const d of dirs) {
    let n = 0;
    while (n < common.length && n < d.length && common[n] === d[n]) {
      n++;
    }
    common = common.slice(0, n);
  }
  if (common.length > 0) {
    return { dir: common.join("/"), count: added.length };
  }
  const tops = new Map<string, number>();
  for (const d of dirs) {
    const top = d[0];
    if (top !== undefined) {
      tops.set(top, (tops.get(top) ?? 0) + 1);
    }
  }
  const [dir, count] = [...tops].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? [];
  // Every added file sits at the root itself: say so with the count.
  return dir === undefined || count === undefined
    ? { dir: ".", count: added.length }
    : { dir, count };
}

/** Seeds one sandbox; past the cap it stops with WF-E308, class by cause (R-PM4). */
export function seedOne(
  input: ExecuteInput,
  deps: ExecuteDeps,
  sandbox: Sandbox,
  hex: () => string,
): void {
  const mutated = [...new Set(input.mutants.map((m) => m.file))];
  const cap = testSeedCap(deps.parentEnv) ?? MAX_SEED_FILES;
  try {
    seedSandbox(
      deps.fs,
      sandbox,
      {
        repo: input.repo,
        files: input.seedFiles,
        mutated,
        ...(input.materialize === undefined ? {} : { materialize: input.materialize }),
        ...(input.gitInit === undefined ? {} : { gitInit: input.gitInit }),
        ...(cap === MAX_SEED_FILES ? {} : { maxFiles: cap }),
      },
      hex,
    );
  } catch (error: unknown) {
    if (!(error instanceof SeedTooLarge)) {
      throw error;
    }
    const caused = input.seedFiles.length - input.addedCount <= cap && error.files > cap;
    const where = caused
      ? addedPlace(input.addedPaths ?? input.changedPaths, input.seedFiles)
      : null;
    stop(
      "WF-E308",
      `the sandbox copy would hold ${error.files} files (${Math.round(error.bytes / 1024 ** 2)} MiB), over the ${cap.toLocaleString("en-US")}-file / 2 GiB limit`,
      "exclude generated files with `.gitignore`, or narrow the copy with `sandbox.copyIgnored`",
      caused ? "repo" : "environment",
      [],
      caused
        ? {
            rule: "T08",
            subRule: "unmeasurable",
            severity: "error",
            file: where?.dir ?? ".",
            message:
              where === null
                ? "this change adds enough files to push the sandbox copy over its limit, so it cannot be measured"
                : `this change adds ${where.count.toLocaleString("en-US")} files ${where.dir === "." ? "at the repository root" : `under ${where.dir}/`}, which pushes the sandbox copy over its ${cap.toLocaleString("en-US")}-file limit, so it cannot be measured`,
          }
        : null,
    );
  }
}

/** Values wouldfail sets in every child (02 §2.7, SEC-24, SEC-32). */
function fixedEnv(input: ExecuteInput, sandbox: Sandbox): Record<string, string> {
  const home = sandbox.home;
  const isolated = input.settings.isolateHome
    ? {
        HOME: home,
        XDG_CONFIG_HOME: `${home}/.config`,
        XDG_CACHE_HOME: `${home}/.cache`,
        XDG_DATA_HOME: `${home}/.local/share`,
      }
    : {};
  return {
    CI: "1",
    TERM: "dumb",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    TMPDIR: sandbox.temp,
    TMP: sandbox.temp,
    TEMP: sandbox.temp,
    PYTHONPYCACHEPREFIX: sandbox.pycache,
    PYTHONDONTWRITEBYTECODE: "1",
    ...isolated,
  };
}

export interface RunParts {
  readonly input: ExecuteInput;
  readonly deps: ExecuteDeps;
  readonly control: ExecutionControl;
  readonly random: (size: number) => Buffer;
  readonly hex: () => string;
  readonly space: RunSpace;
  readonly supervisor: Supervisor | null;
  readonly marker: { readonly name: string };
  readonly deadline: Run["deadline"];
  readonly warnings: string[];
  readonly spawned: { count: number };
}

/** The run context: env, redactor, node binary, jest sequencer, lazy seeding of the rest. */
export function makeRun(parts: RunParts): Run {
  const { input, deps, space, random } = parts;
  const sequencer = `${space.out}/${parts.hex()}.cjs`;
  deps.fs.writeFile(sequencer, JEST_SEQUENCER);
  const passed = buildChildEnv({ parent: deps.parentEnv, pass: input.settings.passEnv, fixed: {} });
  for (const name of passed.secretPassed) {
    parts.warnings.push(
      `${name} looks like a credential and was passed to the tests because you asked for it`,
    );
  }
  const redact = createRedactor(
    secretValuesOf(deps.parentEnv, passed.dropped, passed.secretPassed),
  );
  return {
    obsoleteSnapshots: new Set<string>(),
    ...parts,
    // TC-SEC-124: debug events carry argv and test IDs; they pass the redactor too.
    deps: { ...deps, logger: redactingLogger(deps.logger, redact) },
    env: { hits: randomEnvName(random), load: randomEnvName(random) },
    probeGlobal: randomEnvName(random),
    redact,
    node: nodeFromPath(deps.fs, passed.env["PATH"], deps.nodeBinary),
    nodeArgs: [],
    sequencer,
    dropped: passed.dropped,
    seedRest: () => {
      for (const sandbox of space.sandboxes) {
        if (!sandbox.seeded) {
          seedOne(input, deps, sandbox, parts.hex);
        }
      }
    },
    baselineWorkers: Math.max(1, Math.min(4, deps.host.cpus - 1)),
    childEnv: (sandbox, extra) =>
      buildChildEnv({
        parent: deps.parentEnv,
        pass: input.settings.passEnv,
        fixed: { ...fixedEnv(input, sandbox), ...extra },
      }).env,
  };
}
