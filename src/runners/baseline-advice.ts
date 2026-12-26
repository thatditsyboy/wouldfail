/**
 * DX-5 (PLAN §3.6.31): a red or flaky baseline says which failing tests ran a changed line in the
 * instrumented baseline run, and gives the command that re-runs them locally. There is no option
 * to exclude a test: the user fixes it or the run cannot measure.
 */
import { relative } from "node:path";
import type { TestResult } from "../core/run-types.ts";
import { REDACTED } from "../env/redact.ts";
import type { Sandbox } from "../sandbox/space.ts";
import { type Hit, testIdMapper } from "./baseline.ts";
import type { PytestResult } from "./pytest.ts";
import { type Job, relativeTests } from "./run-context.ts";

export interface BaselineAdvice {
  /** Failing or flaky ids that ran a changed line in the instrumented run. */
  readonly reaching: ReadonlySet<string>;
  /** The command that re-runs `ids` from the repository root, or null when none applies. */
  readonly rerun: (ids: readonly string[]) => string | null;
}

/** At most this many ids in the details, and this many targets in the command. */
const MAX_LISTED = 10;

const SAFE_WORD = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** POSIX shell quoting: a word with anything else in it goes in single quotes. */
export function shellWord(word: string): string {
  return SAFE_WORD.test(word) ? word : `'${word.split("'").join(`'\\''`)}'`;
}

/** Placeholders such as `<no results from the test runner>` name no test. */
const isTestId = (id: string) => !id.startsWith("<");

const fileOf = (id: string) => {
  const at = id.indexOf("::");
  return at === -1 ? id : id.slice(0, at);
};

const unique = (values: readonly string[]) => [...new Set(values)];

const cdInto = (pkg: string) => (pkg === "" ? "" : `cd ${shellWord(pkg)} && `);

/** JS: ids whose test produced a probe hit (module-level hits count for every test in the file). */
export function jsReaching(
  ids: readonly string[],
  hits: readonly Hit[],
  tests: readonly TestResult[],
  sandbox: Sandbox,
): Set<string> {
  const wanted = new Set(ids.filter(isTestId));
  const idOf = testIdMapper(tests);
  const reaching = new Set<string>();
  for (const hit of hits) {
    if (hit.f === null || !hit.f.startsWith(`${sandbox.dir}/`)) {
      continue;
    }
    const file = hit.f.slice(sandbox.dir.length + 1);
    if (hit.t === null) {
      for (const id of wanted) {
        if (fileOf(id) === file) {
          reaching.add(id);
        }
      }
      continue;
    }
    const id = idOf(file, hit.t);
    if (id !== null && wanted.has(id)) {
      reaching.add(id);
    }
  }
  return reaching;
}

/** Python: ids the tracer saw on a changed line, as a test or as the module that collected it. */
export function pyReaching(ids: readonly string[], hits: PytestResult["hits"]): Set<string> {
  const wanted = new Set(ids.filter(isTestId));
  const reaching = new Set<string>();
  for (const lines of hits?.values() ?? []) {
    for (const owners of lines.values()) {
      for (const test of owners.tests) {
        if (wanted.has(test)) {
          reaching.add(test);
        }
      }
      for (const collector of owners.collectors) {
        for (const id of wanted) {
          if (fileOf(id) === fileOf(collector)) {
            reaching.add(id);
          }
        }
      }
    }
  }
  return reaching;
}

/**
 * The local re-run for a JS package (runner or `--cmd`). With no test ids (the runner wrote no
 * results), it re-runs what the baseline ran: the tests related to `sources`.
 */
export function jsRerun(job: Job, sources: readonly string[]) {
  return (ids: readonly string[]): string | null => {
    const cd = cdInto(job.pkg);
    if (job.cmd !== null) {
      return `${cd}${job.cmd}`;
    }
    if (job.resolved === null) {
      return null;
    }
    const vitest = job.resolved.runner === "vitest";
    const files = unique(ids.filter(isTestId).map(fileOf));
    const words =
      files.length > 0
        ? [vitest ? "npx vitest run" : "npx jest", ...relativeTests(job.pkg, files)]
        : [
            vitest ? "npx vitest related --run" : "npx jest --findRelatedTests",
            ...relativeTests(job.pkg, sources),
          ];
    const [head, ...targets] = words;
    return `${cd}${[head, ...targets.slice(0, MAX_LISTED).map(shellWord)].join(" ")}`;
  };
}

/**
 * The local re-run for a pytest package, with the interpreter wouldfail used. With no test ids,
 * it re-runs the baseline's test files (`tests`, package-relative).
 */
export function pyRerun(job: Job, repo: string, python: string, tests: readonly string[]) {
  return (ids: readonly string[]): string | null => {
    const cd = cdInto(job.pkg);
    if (job.cmd !== null) {
      return `${cd}${job.cmd}`;
    }
    const here = job.pkg === "" ? repo : `${repo}/${job.pkg}`;
    const interpreter = python.startsWith(`${repo}/`) ? relative(here, python) : python;
    const named = unique(ids.filter(isTestId));
    const targets = (named.length > 0 ? named : tests).slice(0, MAX_LISTED);
    return `${cd}${[interpreter, "-m", "pytest", ...targets].map(shellWord).join(" ")}`;
  };
}

/**
 * The details of a red (`failing`) or flaky (`flaky`) baseline: the ids that ran a changed line
 * first and marked, then the rest, then the re-run of the marked ones (all of them if none ran a
 * changed line).
 */
export function baselineDetails(
  label: "failing" | "flaky",
  ids: readonly string[],
  advice: BaselineAdvice | null,
  scrub: (text: string) => string = (text) => text,
): string[] {
  const reaching = ids.filter((id) => advice?.reaching.has(id) === true);
  const rest = ids.filter((id) => advice?.reaching.has(id) !== true);
  const lines = [
    ...reaching.map((id) => `${label}: ${scrub(id)} (runs the changed lines)`),
    ...rest.map((id) => `${label}: ${scrub(id)}`),
  ].slice(0, MAX_LISTED);
  const command = advice?.rerun(reaching.length > 0 ? reaching : ids) ?? null;
  if (command !== null) {
    const shown = scrub(command);
    // TC-SEC-124: a command that names a redacted test ID would not run; leave it out.
    lines.push(
      shown.includes(REDACTED)
        ? "re-run locally: left out, it would name a test ID that holds a secret"
        : `re-run locally: ${shown}`,
    );
  }
  return lines;
}

/** `; N of them run the changed lines`, for the headline, when it is known. */
export function reachNote(ids: readonly string[], advice: BaselineAdvice | null): string {
  if (advice === null) {
    return "";
  }
  const n = ids.filter((id) => advice.reaching.has(id)).length;
  return `; ${n} of them run the changed lines`;
}
