#!/usr/bin/env node
// BT-12, BT-13 and BT-16 for the hook (PLAN §3.6.1, plan/agents/phase-8-prep.md §5,
// TC-BEN-112/113/116). Builds the corpus fixtures with bench/corpus/build.py into a temp dir,
// links the pinned vitest from test/.deps (node scripts/test-deps.mjs), adds remote-tracking
// default refs, then times real processes from spawn to exit with process.hrtime.bigint():
//
//   BT-12  README-only Stop: settings entry (bin/wouldfail.cjs hook claude), plugin launcher
//          (integrations/claude-plugin/scripts/hook.mjs with CLAUDE_PROJECT_DIR), Codex payload.
//          30 runs after 3 discarded warm-ups each. Pass: p50 <= 200 ms, allow, no stdout.
//   BT-13  fx-vitest-ts agent-pr applied uncommitted; Stop round 1 evaluates (not timed); the
//          state dir is snapshotted; 30 samples, each restoring the snapshot, of a Stop with
//          stop_hook_active true on the same tree, at maxRounds 1 (cached allow with the
//          survivors) and 2 (cached block reason verbatim). Pass: p50 <= 500 ms, no engine.
//   BT-16  the round-1 block reason on the three agent-pr branches: bytes, sentence endings,
//          out-of-diff items, the equivalence escape line, one probe per SURVIVED row.
//
// Usage: node bench/hooks/measure.mjs [--out bench/results/<date>/hooks] [--runs 30]
//        [--only bt12|bt13|bt16] [--no-bt16]
// BT-12's plugin series points CLAUDE_PROJECT_DIR at a shim project whose
// node_modules/.bin/wouldfail is a sh shim that execs this checkout's bin (as a package manager's
// .bin entry would); the payload's cwd is the fixture.
// Run `npm run build` first. Record `uptime` with the results: BT bars are gated on an idle
// reference machine (PLAN §3.6 protocol).
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { feedbackChecks, worktreeChangedLines } from "./feedback.mjs";

/** @param {string} line */
function print(line) {
  process.stdout.write(`${line}\n`);
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN = join(ROOT, "bin", "wouldfail.cjs");
const PLUGIN = join(ROOT, "integrations", "claude-plugin", "scripts", "hook.mjs");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};
const RUNS = Number(arg("--runs", "30"));
const OUT = arg("--out", null);
/** `--only bt12|bt13|bt16` runs one series (for a dry run). */
const ONLY = arg("--only", null);
const WARMUP = 3;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function timed(cmd, args, input, env) {
  const start = process.hrtime.bigint();
  const r = spawnSync(cmd, args, { input, env, encoding: "utf8" });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  return { ms, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function series(label, run, check) {
  for (let i = 0; i < WARMUP; i++) {
    run();
  }
  const samples = [];
  const problems = new Set();
  for (let i = 0; i < RUNS; i++) {
    const r = run();
    samples.push(r.ms);
    const problem = check(r);
    if (problem !== null) {
      problems.add(problem);
    }
  }
  const out = {
    label,
    runs: RUNS,
    p50: Math.round(percentile(samples, 50) * 10) / 10,
    p95: Math.round(percentile(samples, 95) * 10) / 10,
    problems: [...problems],
    samples: samples.map((s) => Math.round(s * 10) / 10),
  };
  print(
    `${label}: p50 ${out.p50} ms, p95 ${out.p95} ms${out.problems.length ? ` PROBLEMS ${out.problems.join("; ")}` : ""}`,
  );
  return out;
}

function buildCorpus(work) {
  execFileSync(
    "python3",
    ["-I", join(ROOT, "bench", "corpus", "build.py"), "--out", join(work, "build")],
    {
      stdio: "ignore",
    },
  );
  return join(work, "build");
}

/**
 * Each fixture gets its own runner, as bench/corpus/harness/prep.sh links them: the prebuilt deps
 * under BENCH_DEPS (js-vitest, js-jest, py-project/.venv), else test/.deps for the two JS runners.
 * A fixture whose runner cannot be provided throws: a hook sample without its runner measures the
 * missing dependency (WF-E303, WF-E304), not the feedback (PE-9).
 */
const BENCH_DEPS = process.env.BENCH_DEPS ?? null;
const RUNNER_DEPS = {
  "fx-vitest-ts": ["node_modules", "js-vitest/node_modules", "vitest@4.1.12/node_modules"],
  "fx-jest-js": ["node_modules", "js-jest/node_modules", "jest@29.7.0/node_modules"],
  "fx-pytest-py": [".venv", "py-project/.venv", null],
};

function prepare(build, fx, work, name) {
  const repo = join(work, name);
  git(work, "clone", "-q", join(build, fx), repo);
  git(repo, "checkout", "-q", "main");
  // A remote-tracking default ref, as in a real clone (OQ-07 hook fixtures).
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const [link, benchDeps, testDeps] = RUNNER_DEPS[fx];
  const candidates = [
    BENCH_DEPS === null ? null : join(BENCH_DEPS, benchDeps),
    testDeps === null ? null : join(ROOT, "test", ".deps", testDeps),
  ].filter((p) => p !== null && existsSync(p));
  if (candidates.length === 0) {
    throw new Error(`${fx}: no runner to link (set BENCH_DEPS to the corpus deps dir)`);
  }
  symlinkSync(candidates[0], join(repo, link), "dir");
  const binDir = join(repo, link, fx === "fx-pytest-py" ? "bin" : ".bin");
  return { repo, binDir };
}

const payload = (repo, active, session = "bench") =>
  JSON.stringify({
    session_id: session,
    cwd: repo,
    hook_event_name: "Stop",
    stop_hook_active: active,
    transcript_path: "/dev/null",
    last_assistant_message: "Implemented the helpers and added tests. All tests pass.",
  });

/** The fixture's own bin dir first on PATH, as bench/corpus/harness/hooks.sh puts it. */
function env(repo, extra = {}) {
  const bins = [join(repo, ".venv", "bin"), join(repo, "node_modules", ".bin")].filter(existsSync);
  return {
    PATH: [...bins, process.env.PATH].join(":"),
    HOME: process.env.HOME,
    TMPDIR: tmpdir(),
    CLAUDE_PROJECT_DIR: repo,
    ...extra,
  };
}

function bt12(build, work) {
  const { repo } = prepare(build, "fx-vitest-ts", work, "bt12");
  writeFileSync(join(repo, "README.md"), "docs tweak\n", { flag: "a" });
  // The plugin launcher runs <project>/node_modules/.bin/wouldfail: a private bin dir for it.
  const proj = join(work, "bt12-plugin-project");
  mkdirSync(join(proj, "node_modules", ".bin"), { recursive: true });
  const shim = join(proj, "node_modules", ".bin", "wouldfail");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  const noop = (r) =>
    r.status !== 0
      ? `exit ${r.status}`
      : r.stdout.trim() !== ""
        ? `stdout ${r.stdout.trim().slice(0, 80)}`
        : null;
  return [
    series(
      "BT-12 settings entry (claude)",
      () => timed(process.execPath, [BIN, "hook", "claude"], payload(repo, false), env(repo)),
      noop,
    ),
    series(
      "BT-12 plugin launcher (claude)",
      () =>
        timed(
          process.execPath,
          [PLUGIN],
          payload(repo, false),
          env(repo, { CLAUDE_PROJECT_DIR: proj }),
        ),
      noop,
    ),
    series(
      "BT-12 codex payload",
      () => timed(process.execPath, [BIN, "hook", "codex"], payload(repo, false), env(repo)),
      noop,
    ),
  ].map((s) => ({
    ...s,
    note: s.label.includes("plugin")
      ? "CLAUDE_PROJECT_DIR points at a shim project whose .bin/wouldfail execs this checkout; cwd in the payload is the fixture"
      : undefined,
  }));
}

function applyAgentPr(repo) {
  const diff = git(repo, "diff", "main..origin/agent-pr");
  execFileSync("git", ["apply", "--whitespace=nowarn"], { cwd: repo, input: diff });
}

function bt13(build, work) {
  const results = [];
  for (const rounds of [1, 2]) {
    const { repo } = prepare(build, "fx-vitest-ts", work, `bt13-${rounds}`);
    if (rounds !== 1) {
      writeFileSync(
        join(repo, "wouldfail.config.json"),
        `{ "hook": { "maxRounds": ${rounds} } }\n`,
      );
      git(repo, "add", "wouldfail.config.json");
      git(repo, "-c", "user.name=b", "-c", "user.email=b@b.invalid", "commit", "-qm", "rounds");
      git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    }
    applyAgentPr(repo);
    const first = timed(process.execPath, [BIN, "hook", "claude"], payload(repo, false), env(repo));
    const state = join(repo, ".git", "wouldfail");
    const snapshot = join(work, `bt13-${rounds}-snapshot`);
    cpSync(state, snapshot, { recursive: true });
    const firstReason = JSON.parse(first.stdout).reason;
    print(
      `BT-13 round 1 (maxRounds ${rounds}): ${Math.round(first.ms)} ms, ${first.stdout.trim().slice(0, 30)}...`,
    );
    results.push(
      series(
        `BT-13 cached round 2 (maxRounds ${rounds})`,
        () => {
          rmSync(state, { recursive: true, force: true });
          cpSync(snapshot, state, { recursive: true });
          return timed(process.execPath, [BIN, "hook", "claude"], payload(repo, true), env(repo));
        },
        (r) => {
          if (r.status !== 0) {
            return `exit ${r.status}`;
          }
          const out = JSON.parse(r.stdout);
          if (rounds === 1) {
            return typeof out.systemMessage === "string" &&
              /after 1 send-back/.test(out.systemMessage)
              ? null
              : "expected the cached allow notice";
          }
          return out.reason === firstReason ? null : "expected the cached block reason verbatim";
        },
      ),
    );
  }
  return results;
}

/** The Stop's own report mutants (ids and anchors), for the out-of-diff check. */
function lastReportMutants(repo) {
  const path = join(repo, ".git", "wouldfail", "last-report.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).mutants : [];
}

/** Negative-control files per fixture (ground truth), for the 0-false-positive check. */
function negativeControls(fx) {
  const truth = JSON.parse(
    readFileSync(join(ROOT, "bench", "corpus", "ground-truth.json"), "utf8"),
  );
  return truth.fixtures?.[fx]?.branches?.["agent-pr"]?.negative_control_files ?? [];
}

function bt16(build, work) {
  const out = [];
  for (const fx of ["fx-vitest-ts", "fx-jest-js", "fx-pytest-py"]) {
    const { repo } = prepare(build, fx, work, `bt16-${fx}`);
    applyAgentPr(repo);
    const r = timed(process.execPath, [BIN, "hook", "claude"], payload(repo, false), env(repo));
    let reason = null;
    try {
      reason = JSON.parse(r.stdout).reason ?? null;
    } catch {
      reason = null;
    }
    const row = {
      fixture: fx,
      exit: r.status,
      wallMs: Math.round(r.ms),
      decision: reason === null ? "allow" : "block",
      ...(reason === null
        ? { stdout: r.stdout.trim().slice(0, 300) }
        : feedbackChecks({
            reason,
            stdout: r.stdout,
            changed: worktreeChangedLines(
              (args) => git(repo, ...args),
              (path) => readFileSync(join(repo, path), "utf8"),
              "main",
            ),
            negativeControls: negativeControls(fx),
            mutants: lastReportMutants(repo),
          })),
    };
    print(`BT-16 ${fx}: ${JSON.stringify(row)}`);
    out.push(row);
  }
  return out;
}

const work = mkdtempSync(join(tmpdir(), "wf-bench-hooks-"));
try {
  const build = buildCorpus(work);
  const result = {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    loadavg: loadavg().map((l) => Math.round(l * 10) / 10),
    note: "BT bars are gated on an idle reference machine; loadavg is recorded with every run.",
    bt12: ONLY === null || ONLY === "bt12" ? bt12(build, work) : [],
    bt13: ONLY === null || ONLY === "bt13" ? bt13(build, work) : [],
    bt16:
      (ONLY === null || ONLY === "bt16") && !process.argv.includes("--no-bt16")
        ? bt16(build, work)
        : [],
  };
  if (OUT !== null) {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, "hooks.json"), `${JSON.stringify(result, null, 2)}\n`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
