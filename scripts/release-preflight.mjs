// Run by the owner right before `npm stage approve` (PLAN §3.6.29 P9-R2/P9-R3): the npm package
// pins the wouldfail-action release commit computed from the tag (P7-12), so it may be approved
// only once the action repo's tag resolves to exactly that commit. On publish day npm is approved
// before the action's draft release is published to the Marketplace (P9-R3), so a draft is fine
// here. Read-only: `gh release download` and `git ls-remote`, nothing is written anywhere.
// It also runs the hook-b6 test file alone with WOULDFAIL_TEST_HEAVY=1, so the rehearsal covers the
// full-size seed cap case (200,001 files) without the whole suite; `--skip-heavy` leaves it out.
// And the Claude Code plugin route (N-SUP-6): `claude plugin validate` on the marketplace and the
// plugin folder, then an install from a local git clone into a throwaway HOME. CI has no claude
// binary, so this needs one here; a missing claude fails the preflight by name, never a skip.
//   node scripts/release-preflight.mjs --version 0.1.0 [--skip-heavy]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { finish, isMain, ROOT } from "./lib/common.mjs";

/** The test file whose heavy case the preflight runs (N-PM-10 through the hook). */
export const HEAVY_TEST = "test/integration/hook-b6.test.ts";

/**
 * The local heavy check: the hook-b6 file alone with WOULDFAIL_TEST_HEAVY=1. `run` takes the
 * command and its environment and returns the exit status (null when it could not start).
 * @param {{ skip: boolean, run: (cmd: string, args: string[], env: Record<string, string>) => number | null }} input
 * @returns {{ problems: string[], notes: string[] }}
 */
export function heavyCheck({ skip, run }) {
  if (skip) {
    return {
      problems: [],
      notes: [
        `heavy check skipped (--skip-heavy): ${HEAVY_TEST} did not run its 200,001-file case`,
      ],
    };
  }
  const status = run("npx", ["--no", "vitest", "run", HEAVY_TEST], { WOULDFAIL_TEST_HEAVY: "1" });
  return status === 0
    ? { problems: [], notes: [`${HEAVY_TEST} passed with WOULDFAIL_TEST_HEAVY=1`] }
    : {
        problems: [
          `${HEAVY_TEST} with WOULDFAIL_TEST_HEAVY=1 ${status === null ? "could not start" : `exited ${status}`} (needs \`npm ci\` and \`node scripts/test-deps.mjs\`)`,
        ],
        notes: [],
      };
}

/** The plugin folder the root marketplace lists. */
export const PLUGIN_DIR = "integrations/claude-plugin";

/**
 * N-SUP-6: the Claude Code plugin route, as a user takes it. `run` takes the command, its
 * arguments and extra environment, and returns the exit status (null when it could not start).
 * `clone` makes a git clone of this checkout and returns its folder and a throwaway HOME.
 * @param {{ run: (cmd: string, args: string[], env: Record<string, string>) => number | null, clone: () => { repo: string, home: string } }} input
 * @returns {{ problems: string[], notes: string[] }}
 */
export function pluginCheck({ run, clone }) {
  if (run("claude", ["--version"], {}) !== 0) {
    return {
      problems: [
        "claude plugin check (N-SUP-6): the claude binary is missing, so the plugin route was not checked; install Claude Code and run the preflight again",
      ],
      notes: [],
    };
  }
  const problems = [];
  for (const target of [ROOT, join(ROOT, PLUGIN_DIR)]) {
    if (run("claude", ["plugin", "validate", target], {}) !== 0) {
      problems.push(`claude plugin validate ${target} failed`);
    }
  }
  const { repo, home } = clone();
  const env = { HOME: home };
  if (run("claude", ["plugin", "marketplace", "add", repo], env) !== 0) {
    problems.push("claude plugin marketplace add <local clone> failed");
  } else if (run("claude", ["plugin", "install", "wouldfail@wouldfail"], env) !== 0) {
    problems.push("claude plugin install wouldfail@wouldfail from the local clone failed");
  }
  return {
    problems,
    notes:
      problems.length === 0
        ? ["claude plugin: both manifests validate, and it installs from a local clone"]
        : [],
  };
}

export const MAIN_REPO = "thatditsyboy/wouldfail";
export const ACTION_REPO = "thatditsyboy/wouldfail-action";

/**
 * The commit a tag resolves to, from `git ls-remote` output (peeled `^{}` line first).
 * @param {string} lsRemote
 * @param {string} tag
 * @returns {string | null}
 */
export function tagCommit(lsRemote, tag) {
  /** @type {Map<string, string>} */
  const refs = new Map();
  for (const line of lsRemote.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref) {
      refs.set(ref, sha);
    }
  }
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
}

/**
 * @param {{ expected: string, actual: string | null }} facts
 * @returns {string[]}
 */
export function preflightProblems({ expected, actual }) {
  const problems = [];
  if (!/^[0-9a-f]{40}$/.test(expected)) {
    problems.push(`action-sha.txt of the main release is not a commit SHA: "${expected}"`);
  }
  if (actual === null) {
    problems.push(`${ACTION_REPO} has no such tag yet: run and approve its release first`);
  } else if (actual !== expected) {
    problems.push(`${ACTION_REPO} tag is ${actual}, but the npm package pins ${expected}`);
  }
  return problems;
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({
    options: { version: { type: "string" }, "skip-heavy": { type: "boolean" } },
  });
  const version = values.version ?? "";
  const tag = `v${version}`;
  /** @param {string} cmd @param {string[]} args */
  const read = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return null;
    }
  };
  const expected = (
    read("gh", [
      "release",
      "download",
      tag,
      "--repo",
      MAIN_REPO,
      "--pattern",
      "action-sha.txt",
      "--output",
      "-",
    ]) ?? ""
  ).trim();
  const ls = read("git", [
    "ls-remote",
    "--tags",
    `https://github.com/${ACTION_REPO}.git`,
    `refs/tags/${tag}*`,
  ]);
  const actual = ls === null ? null : tagCommit(ls, tag);
  const pinProblems = /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(version)
    ? preflightProblems({ expected, actual })
    : [`--version "${version}" is not a release version`];
  const heavy = heavyCheck({
    skip: values["skip-heavy"] === true,
    run: (cmd, args, env) =>
      spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: "inherit" }).status,
  });
  const scratch = mkdtempSync(join(tmpdir(), "wf-preflight-plugin-"));
  const plugin = pluginCheck({
    run: (cmd, args, env) =>
      spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: "inherit" }).status,
    clone: () => {
      const repo = join(scratch, "repo");
      execFileSync("git", ["clone", "-q", ROOT, repo], { stdio: "inherit" });
      return { repo, home: join(scratch, "home") };
    },
  });
  rmSync(scratch, { recursive: true, force: true });
  const problems = [...pinProblems, ...heavy.problems, ...plugin.problems];
  process.exitCode = finish("release-preflight", problems, [
    ...heavy.notes,
    ...plugin.notes,
    ...(problems.length === 0
      ? [`${ACTION_REPO}@${tag} = ${expected}: npm stage approve may go ahead`]
      : []),
  ]);
}
