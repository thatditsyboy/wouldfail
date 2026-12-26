/**
 * What one run looks like to a test, for QA grid group 6 (test/integration/canary-env-shape.test.ts):
 * the environment's names and value shapes, the GITHUB_* / RUNNER_* / INPUT_* names it can see, the
 * argv shape and the cwd shape. Every queue run must give the same shape.
 *
 * Test file paths in argv are one placeholder each when logged. Mutants select one or more test
 * files, so the number of them differs between runs by design; `queueShape` keeps a single
 * placeholder for the whole list, and the list itself is checked against the mutant selections
 * separately. Everything else (each flag, each env name, the cwd) is compared as logged.
 */
export interface RunLine {
  readonly names: readonly string[];
  readonly values: readonly string[];
  readonly ci: readonly string[];
  readonly argv: readonly string[];
  readonly cwd: string;
}

export const TEST_FILE = "<test>";

/** argv with each run of consecutive test file placeholders collapsed to one. */
export function argvShape(argv: readonly string[]): string[] {
  return argv.filter((x, i) => x !== TEST_FILE || argv[i - 1] !== TEST_FILE);
}

/** The shape every queue run must share. */
export function queueShape(line: RunLine): string {
  return JSON.stringify({
    names: line.names,
    values: line.values,
    ci: line.ci,
    argv: argvShape(line.argv),
    cwd: line.cwd,
  });
}

/** The comparison before 76be27f: argv as logged, one placeholder per test file. */
export function rawShape(line: RunLine): string {
  return JSON.stringify({
    names: line.names,
    values: line.values,
    ci: line.ci,
    argv: line.argv,
    cwd: line.cwd,
  });
}

/** argv as a test logs it: test file paths become the placeholder. */
export function loggedArgv(argv: readonly string[]): string[] {
  return argv.map((a) => (/\.test\.[jt]s$/.test(a) ? TEST_FILE : a));
}
