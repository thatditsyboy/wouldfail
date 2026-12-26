/**
 * The named-skips policy, pure so it can be tested both ways. Under CI every skipped test must be
 * on `test/skip-allowlist.json` with its reason and gate, and every entry must still match a
 * skipped test (a stale entry hides nothing, but it means the list no longer describes the
 * suite), except a load-dependent one and one whose `runsWhenEnv` variable is set. An entry with a
 * `platform` is for a test that runs only there: off it the skip is allowed, on it the test must run
 * and must still exist by that name.
 */
export interface AllowedSkip {
  readonly file: string;
  /** The suite chain and the test name, as vitest's `fullName`. */
  readonly fullName: string;
  readonly reason: string;
  readonly gate: string;
  /** The ruling that allows this skip. */
  readonly ruling: string;
  readonly loadDependent?: boolean;
  readonly runsWhenEnv?: string;
  /** The only `process.platform` this test runs on. */
  readonly platform?: string;
}

export interface SkippedTest {
  readonly file: string;
  readonly fullName: string;
  readonly note: string | undefined;
  /** An it.todo: it never runs, so it needs an allowlist entry like a skip (C13). */
  readonly todo?: boolean;
}

export function skipProblems(input: {
  readonly skipped: readonly SkippedTest[];
  readonly allowlist: readonly AllowedSkip[];
  /** Files that were part of this run: entries for other files are not checked for staleness. */
  readonly files: ReadonlySet<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
  /** Every test of the run, ran or skipped, as `file > full name`. */
  readonly tests: ReadonlySet<string>;
}): string[] {
  const problems: string[] = [];
  // An entry with `runsWhenEnv` covers its skip only while that variable is unset: once it is set
  // the test must run (QA, TC-SEC-055 Linux half; release.yml sets WOULDFAIL_TEST_HEAVY).
  const envSet = (a: AllowedSkip) =>
    a.runsWhenEnv !== undefined && (input.env[a.runsWhenEnv] ?? "") !== "";
  const listed = (t: SkippedTest) =>
    input.allowlist.some(
      (a) =>
        a.file === t.file &&
        a.fullName === t.fullName &&
        a.platform !== input.platform &&
        !envSet(a),
    );
  for (const t of input.skipped) {
    if (!listed(t)) {
      problems.push(
        `${t.todo === true ? "todo" : "skipped"} and not on test/skip-allowlist.json: ${t.file} > ${t.fullName} (${t.note ?? "no reason given"})`,
      );
    }
  }
  for (const a of input.allowlist) {
    if (![a.fullName, a.reason, a.gate, a.ruling].every((v) => typeof v === "string" && v.trim())) {
      problems.push(
        `allowlist entry without a full name, reason, gate or ruling: ${a.file} > ${a.fullName}`,
      );
    }
    const exempt = a.loadDependent === true || a.platform === input.platform || envSet(a);
    const matched = input.skipped.some((t) => t.file === a.file && t.fullName === a.fullName);
    if (
      a.platform === input.platform &&
      input.files.has(a.file) &&
      !input.tests.has(`${a.file} > ${a.fullName}`)
    ) {
      problems.push(`allowlist entry names no test: ${a.file} > ${a.fullName}`);
    }
    if (!exempt && input.files.has(a.file) && !matched) {
      problems.push(`allowlist entry matches no skipped test: ${a.file} > ${a.fullName}`);
    }
  }
  return problems;
}
