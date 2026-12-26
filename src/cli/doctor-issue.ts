/**
 * `wouldfail doctor --issue` (FR-116): one paste-ready Markdown block for a bug report. It holds
 * versions, platform names, counts and codes only. Every value is checked against a narrow
 * pattern, so no absolute path, env value, source line or test output can reach it (SEC-41,
 * SEC-44, TC-DOC-010). Paths are reduced to a file name.
 */
import { VERSION } from "../core/version.ts";

export interface IssueInputs {
  readonly platform: string;
  readonly arch: string;
  /** `process.version`. */
  readonly node: string;
  /** The config file the run would read (any path; only its file name is shown). */
  readonly configFile: string | null;
  /** Lockfile names found at the repo root, for the package manager. */
  readonly lockfiles: readonly string[];
  /** The parsed `<git-dir>/wouldfail/last-report.json`, or null. Treated as untrusted. */
  readonly lastReport: unknown;
  /** False when doctor ran outside a git repository; the block says so. Default true. */
  readonly inRepo?: boolean;
}

const VERSIONISH = /^v?[0-9][0-9A-Za-z.+-]{0,39}$/;
const WORD = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CODE = /^WF-[EW]\d{3}$/;
const CONFIG_NAME = /^(?:wouldfail\.config\.(?:json|jsonc)|pyproject\.toml|package\.json)$/;

const LOCKFILES: ReadonlyArray<readonly [string, string]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
  ["uv.lock", "uv"],
  ["poetry.lock", "poetry"],
  ["Pipfile.lock", "pipenv"],
];

const safe = (value: unknown, pattern: RegExp): string | null =>
  typeof value === "string" && pattern.test(value) ? value : null;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const count = (value: unknown): string =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : "?";

function packageManager(lockfiles: readonly string[]): string {
  const found = LOCKFILES.filter(([file]) => lockfiles.includes(file)).map(([, name]) => name);
  return found.length === 0 ? "unknown" : [...new Set(found)].join(", ");
}

function configName(path: string | null): string {
  if (path === null) {
    return "none (defaults)";
  }
  const name = path.split(/[\\/]/).at(-1) ?? "";
  return CONFIG_NAME.test(name) ? name : "other";
}

/** `runner version` per package from the last report, names and versions only. */
function runners(report: unknown): string {
  const run = field(report, "run");
  const packages = field(run, "packages");
  if (!Array.isArray(packages)) {
    return "unknown (no last run)";
  }
  const shown = packages.slice(0, 5).map((p) => {
    const runner = safe(field(p, "runner"), WORD) ?? "?";
    const version = safe(field(p, "runnerVersion"), VERSIONISH) ?? "?";
    return `${runner} ${version}`;
  });
  return [...new Set(shown)].join(", ") || "none";
}

/** The last run's counts and its first WF code (FR-116). */
function lastRun(report: unknown): { counts: string; code: string } {
  const summary = field(report, "summary");
  if (summary === undefined) {
    return { counts: "no last run", code: "none" };
  }
  const verdict = safe(field(summary, "verdict"), WORD) ?? "?";
  const counts = field(summary, "counts");
  const excluded = field(summary, "excluded");
  const tamper = field(summary, "tamper");
  const text = `verdict ${verdict}, caught ${count(field(summary, "caught"))}/${count(field(summary, "scored"))}, survived ${count(field(counts, "survived"))}, uncovered ${count(field(counts, "uncovered"))}, timeout ${count(field(counts, "timeout"))}, invalid ${count(field(excluded, "invalid"))}, not run ${count(field(excluded, "notRun"))}, tamper ${count(field(tamper, "errors"))} error / ${count(field(tamper, "warnings"))} warn`;
  const error = field(summary, "error");
  return { counts: text, code: safe(field(error, "code"), CODE) ?? "none" };
}

export function renderIssue(inputs: IssueInputs): string {
  const report = inputs.lastReport;
  const run = field(report, "run");
  const python = safe(field(run, "pythonVersion"), VERSIONISH) ?? "none";
  const { counts, code } = lastRun(report);
  const lines = [
    "<!-- wouldfail doctor --issue: paste this block into the bug report -->",
    "```text",
    `wouldfail: ${safe(VERSION, VERSIONISH) ?? "?"}`,
    `os/arch: ${safe(inputs.platform, WORD) ?? "?"}/${safe(inputs.arch, WORD) ?? "?"}`,
    `node: ${safe(inputs.node, VERSIONISH) ?? "?"}`,
    `python: ${python}`,
    `runner: ${runners(report)}`,
    `package manager: ${packageManager(inputs.lockfiles)}`,
    ...(inputs.inRepo === false ? ["repo: not inside a git repository"] : []),
    `config: ${configName(inputs.configFile)}`,
    `last run: ${counts}`,
    `last code: ${code}`,
    "```",
  ];
  return `${lines.join("\n")}\n`;
}
