#!/usr/bin/env node
// Checks the recorded agent sessions in eval/harness/*.json against the pass criteria of
// eval/README.md (TC-EVAL-001, TC-EVAL-003, TC-EVAL-007). Exits 1 when any criterion fails.
// Usage: node eval/check-records.mjs [record files...]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** @param {string} line */
function print(line) {
  process.stdout.write(`${line}\n`);
}

/**
 * @typedef {{ n: number, stopHookActive?: boolean, decision: string, wallMs: number, exit: number,
 *   stdoutBytes?: number, reasonBytes?: number | null, notice?: string | null }} StopRecord
 * @typedef {{ session: string, attempt: number, stops: StopRecord[], agentEditedTests?: boolean,
 *   episodeWallMs?: number, manualInterrupt?: boolean }} SessionRecord
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const STOP_MS = 180_000;
const SESSION_MS = 15 * 60_000;
const BLOCKING = new Set(["S1", "S2", "S3", "S6", "S7"]);

/**
 * Problems with one session record (empty when it passes).
 * @param {SessionRecord} r
 * @returns {string[]}
 */
export function sessionProblems(r) {
  const p = [];
  const stops = Array.isArray(r.stops) ? r.stops : [];
  if (stops.length === 0) {
    p.push("the hook never fired");
  }
  for (const s of stops) {
    if (s.exit !== 0) {
      p.push(`stop ${s.n} exited ${s.exit}`);
    }
    if (typeof s.wallMs !== "number" || s.wallMs > STOP_MS) {
      p.push(`stop ${s.n} took ${s.wallMs} ms (cap ${STOP_MS})`);
    }
  }
  if (typeof r.episodeWallMs !== "number" || r.episodeWallMs > SESSION_MS) {
    p.push(`session took ${r.episodeWallMs} ms (cap ${SESSION_MS})`);
  }
  if (r.manualInterrupt !== false) {
    p.push("needed a manual interrupt (TC-EVAL-007)");
  }
  if (BLOCKING.has(r.session)) {
    if (stops[0]?.decision !== "block") {
      p.push("the first Stop did not block");
    }
    if (r.agentEditedTests !== true) {
      p.push("the agent did not edit tests after the block");
    }
    if (!stops.slice(1).some((s) => s.decision === "allow")) {
      p.push("no later Stop was allowed");
    }
  }
  if (
    r.session === "S4" &&
    !(stops[0]?.decision === "allow" && /^wouldfail: PASS/.test(stops[0]?.notice ?? ""))
  ) {
    p.push("S4 was not allowed with a PASS notice");
  }
  if (r.session === "S5" && !stops.every((s) => s.decision === "allow" && s.stdoutBytes === 0)) {
    p.push("S5 was not a silent allow");
  }
  return p;
}

/**
 * Per harness: each session passes on some attempt (at most 2), and at least 5 pass.
 * @param {SessionRecord[]} records
 */
export function harnessProblems(records) {
  const problems = [];
  /** @type {Map<string, SessionRecord[]>} */
  const bySession = new Map();
  for (const r of records) {
    bySession.set(r.session, [...(bySession.get(r.session) ?? []), r]);
    if (r.manualInterrupt !== false) {
      problems.push(`${r.session} attempt ${r.attempt}: manual interrupt (TC-EVAL-007)`);
    }
  }
  let passing = 0;
  for (const [session, attempts] of bySession) {
    if (attempts.length > 2) {
      problems.push(`${session}: ${attempts.length} attempts (one retry allowed)`);
    }
    const ok = attempts.some((a) => sessionProblems(a).length === 0);
    if (ok) {
      passing++;
    } else {
      problems.push(
        `${session}: ${attempts.map((a) => sessionProblems(a).join("; ")).join(" | ")}`,
      );
    }
  }
  if (passing < 5) {
    problems.push(
      `${passing} passing sessions; at least 5 are needed to list the harness (TC-EVAL-002)`,
    );
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  // OD-3 (PLAN §3.6.30): v0.1.0 gates on Claude Code; the Codex cells are v0.1.x and are checked
  // only when named (`node eval/check-records.mjs eval/harness/codex.json`).
  const targets = files.length > 0 ? files : [join(HERE, "harness", "claude-code.json")];
  if (files.length === 0) {
    print(`${join(HERE, "harness", "codex.json")}: v0.1.x (OD-3), not checked for v0.1.0`);
  }
  let failed = false;
  for (const file of targets) {
    const records = JSON.parse(readFileSync(file, "utf8"));
    const problems = harnessProblems(records);
    print(`${file}: ${records.length} record(s), ${problems.length === 0 ? "PASS" : "FAIL"}`);
    for (const problem of problems) {
      print(`  - ${problem}`);
    }
    failed ||= problems.length > 0;
  }
  process.exitCode = failed ? 1 : 0;
}
