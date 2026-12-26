/**
 * `wouldfail doctor [--issue]` as one call for the CLI dispatcher (FR-09, FR-116, W-08, M-09).
 * It never runs a test, creates a sandbox or spawns a process: it reads the scope analysis, test
 * sources as text, and the last local report.
 *
 *   case "doctor": return runDoctor(analysis, { issue: flag("issue") }, io);
 *
 * Absolute paths may appear here and only here (OQ-06): the repo root. `--issue` prints none.
 */
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { JSON_CONFIG, PYPROJECT } from "../config/discover.ts";
import { ERROR_CATALOGUE, formatDiagnostic } from "../core/errors.ts";
import type { DoctorRunner, ScopeAnalysis } from "../core/pipeline.ts";
import { CAPS, escapeText } from "../render/escape.ts";
import { renderDoctor } from "./doctor.ts";
import { findFixedPorts, portFiles, type SourceText } from "./doctor-checks.ts";
import { renderIssue } from "./doctor-issue.ts";
import { lastReportPath } from "./report-path.ts";

export interface DoctorIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".tox",
  ".next",
]);
const TEST_FILE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.py|(?:^|\/)__tests__\/[^/]+\.[cm]?[jt]sx?)$/;
const MAX_FILES = 2_000;
const MAX_BYTES = 256 * 1024;

function readHead(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(MAX_BYTES);
    const read = readSync(fd, buffer, 0, MAX_BYTES, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Test files under the repo root, as text (first 256 KiB each, at most 2,000 files). Symlinks,
 * dot-directories and dependency or build directories are not followed.
 */
export function collectTestSources(root: string): SourceText[] {
  const out: SourceText[] = [];
  const walk = (dir: string, rel: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (out.length >= MAX_FILES) {
        return;
      }
      const path = join(dir, name);
      const relPath = rel === "" ? name : `${rel}/${name}`;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat === undefined || stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        if (!SKIP_DIRS.has(name) && !name.startsWith(".")) {
          walk(path, relPath);
        }
      } else if (stat.isFile() && TEST_FILE.test(relPath)) {
        out.push({ path: relPath, text: readHead(path) });
      }
    }
  };
  walk(root, "");
  return out;
}

const LOCKFILES = [
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
];

function readLastReport(gitDir: string): unknown {
  try {
    return JSON.parse(readFileSync(lastReportPath(gitDir), "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** WF-W204 on stderr in the FR-103 shape, or nothing (W-08, TC-ERR-001d). */
export function fixedPortNotice(sources: readonly SourceText[]): string {
  const files = portFiles(findFixedPorts(sources));
  if (files.length === 0) {
    return "";
  }
  const shown = files
    .slice(0, 5)
    .map((f) => escapeText(f, "terminal", CAPS.path))
    .join(", ");
  const more = files.length > 5 ? ` and ${files.length - 5} more` : "";
  return formatDiagnostic(
    "WF-W204",
    `tests bind fixed ports, so parallel mutants may collide: ${shown}${more}`,
    'listen on port 0 (any free port) or a per-worker port, or set "concurrency": 1 in wouldfail.config.json',
  );
}

/** WF-W205 for stale `equivalent` fingerprints (TC-ERR-001d). */
export function staleEquivalentNotice(stale: readonly string[]): string {
  if (stale.length === 0) {
    return "";
  }
  return formatDiagnostic(
    "WF-W205",
    `${stale.length} \`equivalent\` fingerprint(s) match no mutant: ${stale
      .slice(0, 3)
      .map((f) => escapeText(f, "terminal", CAPS.name))
      .join(", ")}${stale.length > 3 ? " and more" : ""}`,
    "remove the stale entries from `equivalent` in wouldfail.config.json",
  );
}

/** Where the repository is, for `--issue`; null outside a repository. */
export interface IssueRepo {
  readonly root: string;
  readonly gitDir: string;
}

/** The config file a run would read at the root: the explicit `--config`, the JSON file, or pyproject. */
function issueConfigFile(root: string, explicit: string | null): string | null {
  if (explicit !== null) {
    return explicit;
  }
  if (lstatSync(join(root, JSON_CONFIG), { throwIfNoEntry: false })?.isFile() === true) {
    return JSON_CONFIG;
  }
  try {
    return readFileSync(join(root, PYPROJECT), "utf8").includes("[tool.wouldfail")
      ? PYPROJECT
      : null;
  } catch {
    return null;
  }
}

/**
 * `doctor --issue` (FR-116, review m2): runs before any scope analysis, so a missing repository or
 * a broken config still gives the issue block. It reads only file names and the last report.
 */
export function runDoctorIssue(
  repo: IssueRepo | null,
  configPath: string | null,
  io: DoctorIo,
): number {
  io.stdout(
    renderIssue({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      configFile: repo === null ? configPath : issueConfigFile(repo.root, configPath),
      lockfiles:
        repo === null
          ? []
          : LOCKFILES.filter((f) => {
              const stat = lstatSync(join(repo.root, f), { throwIfNoEntry: false });
              return stat?.isFile() === true;
            }),
      lastReport: repo === null ? null : readLastReport(repo.gitDir),
      inRepo: repo !== null,
    }),
  );
  return 0;
}

/**
 * `wouldfail doctor` (FR-09): the scope, the runner per package and the fixed-port check; runs
 * nothing. A package with no usable runner prints its FR-103 error and exits with that error's
 * code, 3 for WF-E303/WF-E304 (TC-DOC-002), as a run would.
 */
export function runDoctor(
  analysis: ScopeAnalysis,
  io: DoctorIo,
  runners: readonly DoctorRunner[],
  /** WF-E326: Python tamper inputs no interpreter here can read (`pythonTamperReadiness`). */
  unreadPython: { readonly files: readonly string[]; readonly message: string } | null = null,
): number {
  const sources = collectTestSources(analysis.repo.root);
  io.stdout(renderDoctor(analysis, runners));
  let code = 0;
  if (unreadPython !== null) {
    const entry = ERROR_CATALOGUE["WF-E326"];
    io.stderr(formatDiagnostic("WF-E326", unreadPython.message, entry.hint));
    code = entry.exitCode ?? 3;
  }
  const notice = fixedPortNotice(sources);
  if (notice !== "") {
    io.stderr(notice);
  }
  for (const r of runners) {
    // A package with no runner, or Python a run would refuse (WF-E323) or could not use.
    const error = r.kind === "missing" || r.kind === "pytest" ? r.error : null;
    if (error !== null) {
      io.stderr(formatDiagnostic(error.code, error.message, error.hint));
      code = Math.max(code, ERROR_CATALOGUE[error.code].exitCode ?? 3);
    }
  }
  return code;
}
