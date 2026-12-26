/**
 * `wouldfail hook claude|codex` (03 §1.1, PLAN §3.6.3, §3.6.24, §4.2, D10): read the Stop
 * payload, decide, print the harness envelope, exit 0. Never throws, never exits non-zero, never
 * traps.
 *
 * Here: not a Stop, plan mode, not a repository → allow; an unborn HEAD with staged work → allow
 * with a NOT MEASURED notice (review m3). Inside a repository `fast.ts` takes over (base, the
 * WF-W207 rules, empty or docs-only changes, background tasks, switch-off notices) and hands the
 * rest to `evaluate.ts`. A WouldfailError from the git steps goes through `errorStop` by class
 * (P8-W4); only a non-WouldfailError is an "internal error" allow.
 */
import { statSync } from "node:fs";
import { advisoryOf, oneLine, REPORT_ONLY, toWouldfailError } from "../core/errors.ts";
import { nodeFs } from "../core/fs-port.ts";
import { probeHookRepo } from "../core/hook-scope.ts";
import { hookSourceOf, INSTALLED_FILE, parseInstalled, recordRun } from "../core/installed.ts";
import { createLogger, type Logger } from "../core/log.ts";
import { throwFault } from "../core/test-faults.ts";
import { codeSpan } from "../render/escape-markdown.ts";
import { type Harness, type HookArgv, parseHookArgv } from "./argv.ts";
import { ALLOW, allow, type Decision } from "./decide.ts";
import { errorStop } from "./evaluate.ts";
import { type Answer, decideInRepo } from "./fast.ts";
import { type HookInput, parseHookInput } from "./input.ts";
import { type Rendered, render } from "./output.ts";
import { type HookDeps, Notices, type Session } from "./session.ts";
import { readCapped, stateDir, writeAtomic } from "./store.ts";

export type { HookDeps } from "./session.ts";

export interface HookResult extends Rendered {
  readonly harness: Harness | null;
  /** Which path answered (for tests and the BT-12/13 proofs). */
  readonly path: "none" | "fast" | "engine";
  readonly decision: Decision;
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

async function decideStop(
  base: Omit<Session, "hook" | "dir" | "input">,
  input: HookInput,
): Promise<Answer> {
  if ((input.event !== null && input.event !== "Stop") || input.permissionMode === "plan") {
    return { decision: ALLOW, path: "none" };
  }
  const found = probeHookRepo(input.cwd, { env: base.deps.env, logger: base.logger, fs: nodeFs });
  if (found.kind === "none") {
    return { decision: ALLOW, path: "none" };
  }
  if (found.kind === "unborn") {
    // Review m3: staged work under a HEAD with no commit is a change waiting to be committed.
    const notice =
      "wouldfail: NOT MEASURED: HEAD has no commit yet, so the staged change was not checked.";
    return {
      decision: found.staged ? allow(...base.notices.lines(), notice) : ALLOW,
      path: "none",
    };
  }
  const { hook } = found;
  const dir = stateDir(hook.repo.gitDir);
  if (dir === null) {
    const notice =
      "wouldfail: NOT MEASURED: .git/wouldfail is not a directory wouldfail can use, so the change was not checked.";
    return { decision: allow(...base.notices.lines(), notice), path: "none" };
  }
  recordSource(dir, base.harness, base.deps);
  const session: Session = { ...base, input, hook, dir };
  if (found.filterError !== null) {
    // P8-W4: a repo filter that cannot be disabled is repo-class (WF-E309): block once.
    return { decision: await errorStop(session, found.filterError), path: "fast" };
  }
  return decideInRepo(session);
}

/** N-PM-30: which entry ran the hook, at most one write a day per source. */
function recordSource(dir: string, harness: Harness, deps: HookDeps): void {
  const source = hookSourceOf(harness, deps.env["CLAUDE_PLUGIN_ROOT"]);
  const record = parseInstalled(readCapped(`${dir}/${INSTALLED_FILE}`, 64 * 1024));
  const last = record.hooks[source]?.lastRun ?? 0;
  if (deps.now() - last > 24 * 60 * 60 * 1000) {
    writeAtomic(dir, INSTALLED_FILE, `${JSON.stringify(recordRun(record, source, deps.now()))}\n`);
  }
}

function makeLogger(args: HookArgv, deps: HookDeps, notices: Notices): Logger {
  const inner = createLogger({
    verbosity: args.verbosity,
    format: args.logFormat,
    write: deps.stderr,
    clock: { now: deps.now, monotonic: deps.monotonic },
  });
  return {
    verbosity: inner.verbosity,
    format: inner.format,
    enabled: (level) => inner.enabled(level),
    event: (event, fields) => inner.event(event, fields),
    error: (error) => inner.error(error),
    // Advisories become the Stop's notices (OQ-07); also printed on stderr when verbose.
    // REPORT_ONLY codes never reach the agent: WF-W220 would tell the agent under review which
    // check does not cover its change (DECISIONS 2026-12-25). last-report.json keeps it.
    advisory: (advisory) => {
      if (REPORT_ONLY.has(advisory.code)) {
        return;
      }
      notices.advisory(advisory);
      if (inner.enabled("verbose")) {
        inner.advisory(advisory);
      }
    },
  };
}

/** What happens before the payload is trusted: argv, stdin, the test fault. */
async function start(deps: HookDeps, args: HookArgv, notices: Notices): Promise<Answer> {
  const logger = makeLogger(args, deps, notices);
  logger.event("cli.start", {
    command: "hook",
    argv: ["hook", args.harness ?? "?"],
    node: process.version,
  });
  for (const what of args.dropped) {
    notices.advisory(advisoryOf("WF-W206", `${what} ignored in hook mode`));
  }
  const raw = await deps.stdin();
  if (args.harness === null) {
    const name =
      args.rawHarness === null
        ? "no harness"
        : `harness ${JSON.stringify(args.rawHarness.slice(0, 20))}`;
    const notice = `wouldfail: notice WF-E201: ${name} is not supported by ${codeSpan("wouldfail hook")} (use claude or codex), so the stop was allowed.`;
    return { decision: allow(notice), path: "none" };
  }
  if (args.unknown.length > 0) {
    const notice = `wouldfail: notice WF-E201: unknown flag ${args.unknown.join(", ")} on the hook command, so the stop was allowed. Fix: run exactly ${codeSpan(`wouldfail hook ${args.harness}`)}.`;
    return { decision: allow(...notices.lines(), notice), path: "none" };
  }
  // Review m6 and m-F3: `test-faults.ts` reads the switch only in test builds; a release bundle
  // gets its inert stand-in, so the switch's name is not shipped at all.
  if (throwFault(deps.env)) {
    throw new Error("injected hook fault (test build)");
  }
  const parsed = parseHookInput(raw, args.harness, isDirectory);
  if (!parsed.ok) {
    const notice = `wouldfail: the hook input could not be read (${parsed.problem}), so the stop was allowed.`;
    const lines = parsed.problem === "bad-cwd" ? notices.lines() : [...notices.lines(), notice];
    return { decision: allow(...lines), path: "none" };
  }
  const session = { deps, args, harness: args.harness, logger, notices, startedAt: deps.now() };
  return decideStop(session, parsed.input);
}

/** Absolute paths in an internal error message, reduced to their last component (R13). */
export function scrubPaths(text: string): string {
  // Quotes and the backtick are written as escapes so no quote character sits in the source.
  return text.replace(
    /(?:file:\/\/)?\/[^\s\u0027\u0022\u0060)]*\/([^\s\u0027\u0022\u0060)/]+)/g,
    "<path>/$1",
  );
}

/** The whole hook. Resolves with what to print; never rejects. */
export async function runHook(deps: HookDeps): Promise<HookResult> {
  const args = parseHookArgv(deps.argv);
  const notices = new Notices();
  let answer: Answer;
  try {
    answer = await start(deps, args, notices);
  } catch (error: unknown) {
    const wrapped = toWouldfailError(error);
    // Review m7: stderr is the Codex notice channel; no absolute path goes there.
    deps.stderr(`wouldfail: hook error ${wrapped.code}: ${scrubPaths(oneLine(wrapped.message))}\n`);
    // FR-72: a crash never traps; the human gets one line.
    const notice = `wouldfail: the check failed with an internal error (${wrapped.code}), so the stop was allowed.`;
    answer = { decision: allow(...notices.lines(), notice), path: "none" };
  }
  return {
    ...render(args.harness, answer.decision),
    harness: args.harness,
    path: answer.path,
    decision: answer.decision,
  };
}
