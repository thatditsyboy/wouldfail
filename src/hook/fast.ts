/**
 * The hook's steps inside a repository, before the engine (PLAN §3.6.3, premortem M12, M13):
 *
 * 1. base from the default branch (R-WD2); none → OQ-16; a remote-tracking default ref that
 *    resolved at the last successful check and is gone → block once (P8-W3);
 * 2. the changed set; empty or documentation only → allow, with the local-base `WF-W207` once
 *    per episode (P8-W3, R-WD5);
 * 3. background tasks → NOT MEASURED, and the second time for the same tree the check runs
 *    anyway (M13, review m5);
 * 4. base policy (R5), the fingerprint, hook switch-off notices (P8-W5), then evaluate.
 *
 * Any WouldfailError on these steps is decided by its catalogue class (P8-W4): repo-class blocks
 * once, the rest allows with NOT MEASURED. Only a non-WouldfailError is an internal error.
 */
import { toWouldfailError, WouldfailError } from "../core/errors.ts";
import { nodeFs } from "../core/fs-port.ts";
import {
  changedPaths,
  type HookBase,
  hookFingerprint,
  hookPolicy,
  isDocsOnly,
  localBaseAdvisory,
  resolveHookBase,
} from "../core/hook-scope.ts";
import {
  hookSourceOf,
  INSTALLED_FILE,
  installedNotices,
  parseInstalled,
} from "../core/installed.ts";
import { VERSION } from "../core/version.ts";
import { allow, type Decision } from "./decide.ts";
import { errorStop, evaluate, noDefaultBranch, vanishedRemoteBase } from "./evaluate.ts";
import type { HookPolicy } from "./outcome.ts";
import { type HookDeps, policyOf, readState, type Session, writeEntry } from "./session.ts";
import { newEntry } from "./state.ts";
import { readCapped } from "./store.ts";

export type Answer = {
  readonly decision: Decision;
  readonly path: "none" | "fast" | "engine";
};

/** The base config's hook policy, or the notice that allows the stop (R5, TC-HK-009). */
function policyFor(s: Session, base: HookBase): HookPolicy | Answer {
  try {
    const resolved = hookPolicy(s.hook, base, nodeFs);
    for (const advisory of resolved.advisories) {
      s.notices.advisory(advisory);
    }
    return policyOf(resolved.values);
  } catch (error: unknown) {
    const wrapped = toWouldfailError(error);
    return {
      decision: allow(
        ...s.notices.lines(),
        `wouldfail: notice ${wrapped.code}: the wouldfail config on the default branch cannot be used (${wrapped.message}), so the change was not checked.`,
      ),
      path: "fast",
    };
  }
}

/** A default ref that resolved before was remote-tracking (`origin/...`), not a local branch. */
function wasRemote(name: string | null): name is string {
  return name !== null && name.includes("/");
}

/** P8-W3: a no-op Stop on a local base says WF-W207 once per episode. */
function localNoticeOnce(s: Session): void {
  const state = readState(s.dir);
  const entry = state.sessions[s.input.sessionKey] ?? newEntry(VERSION, s.deps.now());
  if (entry.localBaseNoticed === entry.episode) {
    return;
  }
  writeEntry(s, state, { ...entry, localBaseNoticed: entry.episode });
}

/** M13, review m5: the first background allow for a tree is NOT MEASURED; the second checks. */
function backgroundAllow(s: Session, fingerprint: string): Answer | null {
  const state = readState(s.dir);
  const entry = state.sessions[s.input.sessionKey] ?? newEntry(VERSION, s.deps.now());
  if (entry.backgroundFingerprint === fingerprint) {
    return null;
  }
  writeEntry(s, state, { ...entry, backgroundFingerprint: fingerprint });
  const notice =
    "wouldfail: NOT MEASURED: background tasks are still running, so this stop was not checked; a second stop of the same change is checked anyway.";
  return { decision: allow(...s.notices.lines(), notice), path: "fast" };
}

/** P8-W5: a hook entry or switch that turns wouldfail off, as notices for this Stop. */
function switchOffNotices(s: Session): void {
  const record = parseInstalled(readCapped(`${s.dir}/${INSTALLED_FILE}`, 64 * 1024));
  const running = hookSourceOf(s.harness, s.deps.env["CLAUDE_PLUGIN_ROOT"]);
  for (const notice of installedNotices(nodeFs, s.hook.repo.root, record, running)) {
    s.notices.add(`wouldfail: notice: ${notice}`);
  }
}

async function steps(s: Session): Promise<Answer> {
  let base: HookBase;
  try {
    base = resolveHookBase(s.hook);
  } catch (error: unknown) {
    if (error instanceof WouldfailError && error.code === "WF-E208") {
      return { decision: await noDefaultBranch(s, error), path: "fast" };
    }
    throw error;
  }
  if (base.local) {
    const was = readState(s.dir).repo.lastSuccess?.defaultBranch ?? null;
    if (wasRemote(was)) {
      const vanished = await vanishedRemoteBase(s, base, was);
      if (vanished !== null) {
        return { decision: vanished, path: "fast" };
      }
    }
  }
  const paths = changedPaths(s.hook.git, base.base);
  if (paths.length === 0 || isDocsOnly(paths)) {
    const entry = readState(s.dir).sessions[s.input.sessionKey];
    if (base.local && entry?.localBaseNoticed !== (entry?.episode ?? 1)) {
      s.notices.advisory(localBaseAdvisory(base.defaultBranch));
      localNoticeOnce(s);
    }
    return { decision: allow(...s.notices.lines()), path: "fast" };
  }
  if (base.local) {
    s.notices.advisory(localBaseAdvisory(base.defaultBranch));
  }
  const root = s.hook.repo.root;
  const fingerprint = hookFingerprint({ root, base: base.base, version: VERSION, paths });
  if (s.input.backgroundTasks > 0) {
    const answer = backgroundAllow(s, fingerprint);
    if (answer !== null) {
      return answer;
    }
  }
  const policy = policyFor(s, base);
  if ("decision" in policy) {
    return policy;
  }
  switchOffNotices(s);
  let usedEngine = false;
  const deps: HookDeps = {
    ...s.deps,
    loadEngine: () => {
      usedEngine = true;
      return s.deps.loadEngine();
    },
  };
  const decision = await evaluate({ ...s, deps }, base, fingerprint, policy);
  return { decision, path: usedEngine ? "engine" : "fast" };
}

/** From a usable repository to the decision; WouldfailErrors decided by class (P8-W4). */
export async function decideInRepo(s: Session): Promise<Answer> {
  try {
    return await steps(s);
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      return { decision: await errorStop(s, error), path: "fast" };
    }
    throw error;
  }
}
