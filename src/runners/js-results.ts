/**
 * vitest and jest JSON results (02 §2.9.2, SEC-70). Both reporters write the jest shape:
 * `testResults[]` per file with `name`, `status`, `message`, `startTime`, `endTime` and
 * `assertionResults[]` with `ancestorTitles`, `title`, `status`, `failureMessages`. Files larger
 * than 50 MiB are refused before parsing; path-keyed data goes into Maps.
 */
import type { FileError, ParsedResults, TestOutcome, TestResult } from "../core/run-types.ts";

export const MAX_RESULTS_BYTES = 50 * 1024 * 1024;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** CSI escape sequences (ESC `[` params letter); built from a char code to keep the source printable. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** The assertion message without its stack trace (frames carry absolute paths, R13). */
export function firstFailure(text: string): string {
  const lines = stripAnsi(text).split("\n");
  const stack = lines.findIndex((line) => /^\s+at\s/.test(line));
  return (stack < 0 ? lines : lines.slice(0, stack)).join("\n").trim();
}

function outcomeOf(status: unknown): TestOutcome | null {
  switch (status) {
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "pending":
    case "skipped":
    case "todo":
    case "disabled":
    case "focused":
      return "skipped";
    default:
      return null;
  }
}

/** Repo-relative test path: strips the sandbox working dir prefix (realpath or not). */
export function relativeTo(roots: readonly string[], path: string): string {
  for (const root of roots) {
    if (path.startsWith(`${root}/`)) {
      return path.slice(root.length + 1);
    }
  }
  return path;
}

/** The canonical JS test id (no-bail spec §5): `<file>::<suite chain > name>`. */
export function jsTestId(file: string, ancestors: readonly string[], title: string): string {
  return `${file}::${[...ancestors, title].join(" > ")}`;
}

/** vitest marks a file whose tests all passed as failed, with this message. */
const OBSOLETE_FILE = /^Obsolete snapshots found\b/;

/**
 * Obsolete snapshots, and nothing else the results show, made the runner fail: vitest (4 and
 * later) and jest then write `success: false` with no failed test. jest runs with its own reporter
 * only, so no other cause looks like this. vitest does not write unhandled errors down at all: the
 * baseline reads those from the output (baseline-exit.ts).
 */
function obsoleteOnly(data: Json, tests: readonly TestResult[], errors: number): boolean {
  const snapshot = isObject(data["snapshot"]) ? data["snapshot"] : {};
  const count = (from: Json, key: string) => Number(from[key] ?? 0);
  return (
    data["success"] === false &&
    data["wasInterrupted"] !== true &&
    count(data, "numFailedTests") === 0 &&
    count(data, "numRuntimeErrorTestSuites") === 0 &&
    count(snapshot, "unmatched") === 0 &&
    count(snapshot, "unchecked") + count(snapshot, "filesRemoved") > 0 &&
    errors === 0 &&
    tests.some((t) => t.outcome === "passed") &&
    tests.every((t) => t.outcome !== "failed")
  );
}

export type ParseOutcome =
  | { readonly kind: "ok"; readonly results: ParsedResults }
  | { readonly kind: "too-large" | "malformed" };

/** Parses one results file. `roots` are the sandbox dirs the absolute paths may start with. */
export function parseJsResults(bytes: Buffer, roots: readonly string[]): ParseOutcome {
  if (bytes.length > MAX_RESULTS_BYTES) {
    return { kind: "too-large" };
  }
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { kind: "malformed" };
  }
  if (!isObject(data) || !Array.isArray(data["testResults"])) {
    return { kind: "malformed" };
  }
  const tests: TestResult[] = [];
  const fileErrors: FileError[] = [];
  const obsoleteFiles: FileError[] = [];
  const fileDurations = new Map<string, number>();
  for (const fileResult of data["testResults"] as unknown[]) {
    if (!isObject(fileResult) || typeof fileResult["name"] !== "string") {
      return { kind: "malformed" };
    }
    const file = relativeTo(roots, fileResult["name"]);
    const start = Number(fileResult["startTime"]);
    const end = Number(fileResult["endTime"]);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      fileDurations.set(file, Math.round(end - start));
    }
    const assertions = Array.isArray(fileResult["assertionResults"])
      ? (fileResult["assertionResults"] as unknown[])
      : [];
    let failedHere = false;
    for (const assertion of assertions) {
      if (!isObject(assertion)) {
        continue;
      }
      const outcome = outcomeOf(assertion["status"]);
      if (outcome === null) {
        continue;
      }
      const ancestors = Array.isArray(assertion["ancestorTitles"])
        ? (assertion["ancestorTitles"] as unknown[]).map(String)
        : [];
      const title = String(assertion["title"] ?? "");
      const messages = Array.isArray(assertion["failureMessages"])
        ? (assertion["failureMessages"] as unknown[]).map(String)
        : [];
      failedHere ||= outcome === "failed";
      tests.push({
        id: jsTestId(file, ancestors, title),
        file,
        outcome,
        message: outcome === "failed" ? firstFailure(messages[0] ?? "") : null,
        durationMs: Math.round(Number(assertion["duration"] ?? 0) || 0),
      });
    }
    const execError = fileResult["testExecError"];
    const message = stripAnsi(
      String(fileResult["message"] ?? "") ||
        (isObject(execError) ? String(execError["message"] ?? "") : ""),
    );
    if (fileResult["status"] === "failed" && !failedHere) {
      const ran = assertions.length > 0 && OBSOLETE_FILE.test(message);
      (ran ? obsoleteFiles : fileErrors).push({
        file,
        message: message || "the test file failed to load",
      });
    }
  }
  if (obsoleteOnly(data, tests, fileErrors.length)) {
    return { kind: "ok", results: { tests, fileErrors, fileDurations, obsoleteOnly: true } };
  }
  return {
    kind: "ok",
    results: { tests, fileErrors: [...fileErrors, ...obsoleteFiles], fileDurations },
  };
}
