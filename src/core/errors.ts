/**
 * Typed errors and the FR-103 diagnostic shape (PLAN §4.2, R1, quality gate Q3).
 *
 * This file is the single source of the error catalogue. scripts/gen-docs.mjs renders
 * docs/errors.md from it, and test/unit/core/errors.test.ts checks it against PLAN §4.2.
 * The first digit of every `WF-E<nnn>` code is the process exit code.
 */

export type ErrorClass = "usage" | "environment" | "repo" | "internal" | "warning" | "notice";
export type Severity = "error" | "warning" | "notice";

export interface CatalogueEntry {
  /** Exit code for errors; `null` for warnings and notices, which never change the exit code. */
  readonly exitCode: 2 | 3 | 4 | null;
  readonly errorClass: ErrorClass;
  /** One line for docs/errors.md: what the code means. */
  readonly title: string;
  /** Default fix line. Always names a flag, a config key or a command (TC-ERR-003). */
  readonly hint: string;
}

export const ISSUE_URL = "https://github.com/thatditsyboy/wouldfail/issues/new?template=bug.yml";
export const ERRORS_DOCS_URL = "https://github.com/thatditsyboy/wouldfail/blob/main/docs/errors.md";

const usage = (title: string, hint: string): CatalogueEntry => ({
  exitCode: 2,
  errorClass: "usage",
  title,
  hint,
});
const env = (title: string, hint: string): CatalogueEntry => ({
  exitCode: 3,
  errorClass: "environment",
  title,
  hint,
});
const repo = (title: string, hint: string): CatalogueEntry => ({
  exitCode: 3,
  errorClass: "repo",
  title,
  hint,
});
const advisory = (errorClass: "warning" | "notice", title: string, hint: string) =>
  ({ exitCode: null, errorClass, title, hint }) satisfies CatalogueEntry;

export const ERROR_CATALOGUE = {
  "WF-E201": usage("unknown flag or bad flag value", "run `wouldfail --help` to see every flag"),
  "WF-E202": usage(
    "invalid range syntax",
    "pass a range such as `wouldfail main...HEAD`; refs may use letters, digits and . _ / ~ ^ @ { } -",
  ),
  "WF-E203": usage(
    "unknown config key",
    "remove the key or fix its spelling; `wouldfail schema config` lists every key",
  ),
  "WF-E204": usage(
    "invalid config value, mutually exclusive keys, or a hard-denied env name",
    "fix the value in wouldfail.config.json; `wouldfail schema config` lists the allowed values",
  ),
  "WF-E205": usage(
    "more than one config file",
    "keep one of wouldfail.config.json and `[tool.wouldfail]` in pyproject.toml, or pass `--config <path>`",
  ),
  "WF-E206": usage(
    "config parse error",
    "fix the syntax at the reported line and column, or pass `--config <path>`",
  ),
  "WF-E207": usage(
    "ambiguous test runner",
    'set `"runner"` in wouldfail.config.json or pass `--runner vitest|jest|pytest`',
  ),
  "WF-E208": usage("no default branch found", "pass a range, e.g. wouldfail <base>...HEAD"),
  "WF-E209": usage(
    "executable config file present",
    "move the settings into wouldfail.config.json (JSON with comments) and delete the executable file",
  ),
  "WF-E210": usage(
    "GitHub event not allowed for this Action mode",
    "run `mode: analyze` on pull_request or push, and `mode: badge` only on push (see `wouldfail init --github`)",
  ),
  "WF-E301": env(
    "not a git repository, or no commits yet",
    "run wouldfail inside a git repository with at least one commit (`git commit`)",
  ),
  "WF-E302": env(
    "ref not found",
    "check the name with `git rev-parse --verify <ref>`, or fetch it with `git fetch origin <ref>`",
  ),
  "WF-E303": env(
    "no test runner detected",
    'install vitest, jest or pytest, or pass `--cmd "<test command>"`',
  ),
  "WF-E304": env(
    "unsupported Node, runner, Python or pytest version",
    "upgrade to a supported version; `wouldfail doctor` prints the versions found and required",
  ),
  "WF-E305": env(
    "Python interpreter or pytest not found",
    'pass `--python <path>` (or set `"python"`) to an interpreter that has pytest installed',
  ),
  "WF-E306": repo(
    "red baseline: tests fail on unmodified code in the sandbox",
    "fix the failing tests; if they need env vars, add them to `env.pass` or pass `--pass-env NAME`",
  ),
  "WF-E307": repo(
    "too many breaks gave no usable result to decide the outcome",
    "if breaks did not run in time, raise `--budget` (config `budget`) or lower `--max-mutants`; if their runs ended early, make every test run to its end",
  ),
  "WF-E308": env(
    "sandbox creation failed, or less than 1 GiB of free disk",
    "free disk space or point TMPDIR at a larger disk; `wouldfail doctor` shows the sandbox root",
  ),
  "WF-E309": repo(
    "isolation not proven: mutants were not loaded from the sandbox",
    "remove editable installs or links that shadow the sources; `wouldfail doctor` shows where imports resolve",
  ),
  "WF-E310": env(
    "git is older than 2.30",
    "install git 2.30 or newer (check with `git --version`)",
  ),
  "WF-E311": env(
    "no merge base: history is missing",
    "fetch full history: set `fetch-depth: 0` on actions/checkout, or run `git fetch --unshallow`",
  ),
  "WF-E312": repo(
    "a null-mutant canary was caught: the tests react to the harness or are nondeterministic",
    "make the tests deterministic, then re-run `wouldfail`",
  ),
  "WF-E314": repo(
    "flaky baseline: the two baseline runs disagree",
    "fix or quarantine the flaky tests listed above, then re-run `wouldfail`",
  ),
  "WF-E315": env(
    "unsupported platform",
    "run wouldfail under WSL, or pass `--unsupported-platform` to try anyway",
  ),
  "WF-E316": env(
    "the base or `before` commit is unreachable",
    "fetch the missing commit (`fetch-depth: 0` on actions/checkout) or pass a range",
  ),
  "WF-E317": repo(
    "the baseline run exceeded its 10-minute cap",
    "speed up the suite or keep `--selection related` so fewer tests run",
  ),
  "WF-E318": repo(
    "more changed source files than the 200-file cap: the change cannot be measured whole",
    "split the change into smaller pull requests, or narrow the run with `--include`",
  ),
  "WF-E319": repo(
    "the change made a source file unreadable as text (a NUL byte or invalid UTF-8)",
    "keep the file plain UTF-8 text; move binary data to its own file (`wouldfail doctor` names the file)",
  ),
  "WF-E320": repo(
    "the change grew a source file past the 1 MiB limit",
    "split the file, or move the data it holds out of the source file (`wouldfail doctor` names the file)",
  ),
  "WF-E321": repo(
    "breaks were made but none could be scored",
    "check that the selected tests load the changed code; `wouldfail --verbose` shows why each mutant was not scored",
  ),
  "WF-E322": repo(
    "a changed source file could not be analysed (parse error, analysis limit, crash, timeout or encoding)",
    "`wouldfail doctor` names the file and the reason; fix the syntax, or split the file so it can be analysed",
  ),
  "WF-E323": repo(
    "the change supplies its own interpreter or virtualenv",
    'keep the virtualenv out of git (add it to .gitignore), or pass `--python <path>` (or set `"python"`) to a trusted interpreter',
  ),
  "WF-E324": env(
    "a debugger is attached or a Node inspector flag is set for wouldfail itself",
    "remove --inspect and --debug flags from NODE_OPTIONS and the node command line, and run wouldfail without a debugger",
  ),
  "WF-E325": env(
    "run interrupted by a signal: nothing was measured (the Action exits 128 + the signal number)",
    "re-run the job; if it stops again, look for a test or setup script in the change that signals its parent processes, and run `wouldfail` locally to see which",
  ),
  "WF-E326": env(
    "the change touches Python test files the tamper rules cannot read here (no Python 3.10 or newer, or its helper failed)",
    "install Python 3.10 or newer, or put it on PATH, then re-run `wouldfail`",
  ),
  "WF-E327": repo(
    "a changed test file could not be read by the tamper rules",
    "make the test file parse (and keep it under 4 MiB), then re-run `wouldfail`",
  ),
  "WF-E329": repo(
    "this repository is a partial clone and is missing objects the check needs; nothing was measured",
    "run `git diff -M --stat <base> <head>` for the checked range once in your own shell so git downloads what is missing, then run wouldfail again",
  ),
  "WF-E330": repo(
    "a test left files in its sandbox that wouldfail could not remove before the next run: nothing was measured",
    "remove whatever in the tests sets file flags (`chflags`, `chattr +i`) or root ownership on files it creates; the message names the paths, and `wouldfail --keep-sandbox` keeps the sandbox to look at them",
  ),
  "WF-E331": repo(
    "wouldfail could not make sure that vitest's module cache was off, so a test could change what another run loads: nothing was measured",
    "remove `fsModuleCache` and `fsModuleCachePath` (under `experimental` in vitest 4) from the vitest configuration and its plugins, then re-run `wouldfail`; if this vitest is newer than wouldfail knows, update wouldfail",
  ),
  "WF-E332": repo(
    "the test runner failed on unmodified code before it ran any test: nothing was measured",
    "run the related tests yourself (`npx vitest run`, `npx jest` or `pytest`) and fix what the runner reports; `wouldfail --keep-sandbox` keeps the copy it ran in",
  ),
  "WF-E333": repo(
    "this project installs with Plug'n'Play and no usable node_modules, which wouldfail does not support in v0.1.0",
    "set `nodeLinker: node-modules` in .yarnrc.yml and run `yarn install` (pnpm: remove `symlink: false` from pnpm-workspace.yaml and run `pnpm install`), then re-run `wouldfail`",
  ),
  "WF-E401": {
    exitCode: 4,
    errorClass: "internal",
    title: "internal error (a bug in wouldfail)",
    hint: `report it at ${ISSUE_URL}`,
  },
  "WF-E402": {
    exitCode: 4,
    errorClass: "internal",
    title: "integrity violation: the working tree or .git changed during the run",
    hint: `check \`git status\`, then report it at ${ISSUE_URL}`,
  },
  "WF-W101": advisory(
    "warning",
    "`hook.maxRounds` above 3 was clamped to 3",
    "set `hook.maxRounds` to 1, 2 or 3",
  ),
  "WF-W102": advisory(
    "warning",
    "deprecated config key or flag",
    "use the replacement named in the warning; `wouldfail schema config` lists current keys",
  ),
  "WF-W201": advisory(
    "notice",
    "an untracked `.env*` file that is not gitignored was copied into the sandbox",
    "add the file to .gitignore, or list it in `sandbox.copyIgnored` on purpose",
  ),
  "WF-W202": advisory(
    "notice",
    "more than half of the caught mutants were caught only by timing out",
    "look for hanging tests; raise `timeoutFactor` if the suite is only slow",
  ),
  "WF-W203": advisory(
    "notice",
    "badge history push skipped: `before` is zero or unreachable",
    "nothing to do; the next push with a reachable `before` records history (`wouldfail init --badge`)",
  ),
  "WF-W204": advisory(
    "notice",
    "tests bind fixed ports, so parallel mutants may collide",
    "make test ports configurable, or lower `--concurrency`",
  ),
  "WF-W205": advisory(
    "notice",
    "stale `equivalent` fingerprints match no mutant",
    "remove the stale entries from `equivalent` in wouldfail.config.json",
  ),
  "WF-W206": advisory(
    "notice",
    "an input that may not change policy in this mode was ignored",
    "change policy in wouldfail.config.json on the default branch; hook and Action mode read it from there",
  ),
  "WF-W209": advisory(
    "notice",
    "the change declares a Node version that excludes the Node that ran the tests",
    "set `node-version` on actions/setup-node (or run `nvm use`) to a Node the change declares, or widen the declared range",
  ),
  "WF-W212": advisory(
    "notice",
    "the tests ran with the real HOME, which is not reset between runs",
    "pass `--isolate-home` so every run gets an empty HOME, as the Action always does",
  ),
  "WF-W207": advisory(
    "notice",
    "the hook base fell back to the local default branch: reduced trust",
    "fetch the default branch so `origin/HEAD` or `origin/main` exists (`git remote set-head origin --auto`)",
  ),
  "WF-W208": advisory(
    "notice",
    "source was moved to a test or excluded path; later changes there are not measured",
    "keep source under a source path, or set `testPatterns` if the new path really holds only tests; this run measured it as source (R-WD8)",
  ),
  "WF-W210": advisory(
    "notice",
    "some selected mutants did not run, suspicious kills were not confirmed or runs gave no usable result; counting them as survived would not change the outcome, and the report shows the worse verdict if they change that",
    "raise `budget` in wouldfail.config.json, or narrow the change, to measure every selected mutant",
  ),
  "WF-W211": advisory(
    "notice",
    "measured source shrank while a file wouldfail does not measure gained code, with nothing linking them",
    "if the code moved, keep it under a source path or remove the path from `exclude`; otherwise nothing to do (R-WD8, PE-10a)",
  ),
  "WF-W219": advisory(
    "warning",
    "wouldfail could not remove some of its own temporary folders after the run",
    "the message names them: clear any file flags a test set (`chflags -R 0 <path>` on macOS) and delete them, then find the test that sets them with `wouldfail --keep-sandbox`",
  ),
  "WF-W220": advisory(
    "notice",
    "no text canary could be placed for this change; tests that compare its source text line by line are checked by rule T11 alone",
    "nothing to do: statement canaries still ran, and tamper rule T11 flags tests that read source files (its severity is set in `wouldfail.config.json`)",
  ),
} as const satisfies Record<string, CatalogueEntry>;

export type CatalogueCode = keyof typeof ERROR_CATALOGUE;
export type ErrorCode = Extract<CatalogueCode, `WF-E${string}`>;
export type WarningCode = Extract<CatalogueCode, `WF-W${string}`>;

/** Structured context for logs and reports. Never holds env values (SEC-45). */
export type ErrorDetails = Readonly<Record<string, string | number | boolean | readonly string[]>>;

/**
 * The only error type thrown across module boundaries (02 §5.4). Third-party exceptions are
 * wrapped where they enter our code.
 */
export class WouldfailError extends Error {
  readonly code: ErrorCode;
  readonly hint: string;
  readonly details: ErrorDetails | undefined;

  constructor(code: ErrorCode, message: string, hint?: string, details?: ErrorDetails) {
    super(message);
    this.name = "WouldfailError";
    this.code = code;
    this.hint = hint ?? ERROR_CATALOGUE[code].hint;
    this.details = details;
  }

  get exitCode(): 2 | 3 | 4 {
    return exitCodeOf(this.code);
  }

  get errorClass(): ErrorClass {
    return ERROR_CATALOGUE[this.code].errorClass;
  }
}

/** A warning or notice: printed in the FR-103 shape, never changes the exit code. */
export interface Advisory {
  readonly code: WarningCode;
  readonly message: string;
  readonly hint: string;
}

export function advisoryOf(code: WarningCode, message: string, hint?: string): Advisory {
  return { code, message, hint: hint ?? ERROR_CATALOGUE[code].hint };
}

export function exitCodeOf(code: ErrorCode): 2 | 3 | 4 {
  const exit = ERROR_CATALOGUE[code].exitCode;
  if (exit === null) {
    throw new Error(`${code} has no exit code`);
  }
  return exit;
}

export function severityOf(code: CatalogueCode): Severity {
  const cls = ERROR_CATALOGUE[code].errorClass;
  return cls === "warning" ? "warning" : cls === "notice" ? "notice" : "error";
}

/** C0 and C1 controls, DEL, and bidi controls: never printed raw in a diagnostic line. */
export function isUnprintable(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

/** Collapses a value to one printable line. */
export function oneLine(text: string): string {
  let out = "";
  for (const char of text) {
    out += isUnprintable(char.codePointAt(0) ?? 0) ? " " : char;
  }
  return out.replace(/ {2,}/g, " ").trim();
}

/** Renders the three-line FR-103 shape: what, fix, docs anchor. */
export function formatDiagnostic(code: CatalogueCode, what: string, hint: string): string {
  const anchor = code.toLowerCase();
  return (
    `wouldfail: ${severityOf(code)} ${code}: ${oneLine(what)}\n` +
    `  fix:  ${oneLine(hint)}\n` +
    `  docs: ${ERRORS_DOCS_URL}#${anchor}\n`
  );
}

export function formatError(error: WouldfailError): string {
  return formatDiagnostic(error.code, error.message, error.hint);
}

export function formatAdvisory(advisory: Advisory): string {
  return formatDiagnostic(advisory.code, advisory.message, advisory.hint);
}

/** Wraps anything thrown by third-party or runtime code at a module boundary (Q3). */
export function toWouldfailError(error: unknown): WouldfailError {
  if (error instanceof WouldfailError) {
    return error;
  }
  const what = error instanceof Error ? error.message : String(error);
  return new WouldfailError("WF-E401", `internal error: ${what}`);
}

/** Process exit codes (PLAN §4.2, 02 §3.4): the public contract, rendered into docs/exit-codes.md. */
export const EXIT_CODES = [
  [
    0,
    "pass; no breaks to run; warn with `failOn: fail`; any verdict in observe mode; demo; doctor OK; `--dry-run`; `hook` always",
  ],
  [
    1,
    "gate mode and verdict at or above `failOn`, or no breaks to run with `failOnUnmeasured`, or a repo-caused error in Action gate mode",
  ],
  [2, "`WF-E2xx`: usage or config error"],
  [3, "`WF-E3xx`: cannot measure"],
  [4, "`WF-E4xx`: internal error (prints the version and the issue URL)"],
  [129, "interrupted by SIGHUP, after cleanup"],
  [130, "interrupted by SIGINT, after cleanup"],
  [143, "interrupted by SIGTERM, after cleanup"],
] as const;

/**
 * Codes a run reports as a notice when its verdict stands without them: on a FAIL from the other
 * files, the test files the tamper rules could not read (WF-E326, WF-E327). Every format shows
 * them, so a reader of any one output knows the tamper findings are not complete.
 */
export const READ_GAP_CODES: ReadonlySet<string> = new Set(["WF-E326", "WF-E327"]);

/** Notices for the report and the CLI only, never the hook's text to the agent (DECISIONS 2026-12-25). */
export const REPORT_ONLY: ReadonlySet<string> = new Set(["WF-W220"]);
