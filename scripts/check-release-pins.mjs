// Release check for the workflow pins (TC-REL-012, PLAN §3.6.29 P9-R1/P9-R2, review M10 and RB-3):
// 1. templates/*.yml rendered with the real action pin pass `check-actions` in release mode (no
//    placeholder left, every pin a SHA with its version comment);
// 2. with --tarball, the packed CLI's `init --github`, run in a scratch repo, writes exactly that
//    pin everywhere, never the development build's all-zero SHA, and says nothing about a
//    development build.
//   node scripts/check-release-pins.mjs --sha <40-hex> --version <x> [--tarball <wouldfail-x.tgz>]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkWorkflow, WRITE_ALLOWLIST } from "./check-actions.mjs";
import { finish, isMain, ROOT } from "./lib/common.mjs";
import { renderTemplate } from "./render-templates.mjs";

const HEX40 = /^[0-9a-f]{40}$/;

/**
 * Problems in a workflow text that should carry `pin` for every wouldfail-action use.
 * @param {string} label
 * @param {string} text
 * @param {string} sha
 * @param {string} version
 */
export function pinProblems(label, text, sha, version) {
  const problems = [];
  const want = `thatditsyboy/wouldfail-action@${sha} # v${version}`;
  const uses = [...text.matchAll(/thatditsyboy\/wouldfail-action@\S+(?: # \S+)?/g)].map(
    (m) => m[0],
  );
  if (uses.length === 0) {
    problems.push(`${label}: no wouldfail-action step`);
  }
  for (const use of uses) {
    if (use !== want) {
      problems.push(`${label}: "${use}", expected "${want}"`);
    }
  }
  if (/@0{40}\b/.test(text)) {
    problems.push(`${label}: an all-zero development pin`);
  }
  return problems;
}

/**
 * Step 1: every template rendered with the release pin, linted in release mode.
 * @param {string} sha
 * @param {string} version
 * @param {string} [root]
 */
export function templateProblems(sha, version, root = ROOT) {
  const problems = [];
  for (const name of readdirSync(join(root, "templates"))
    .filter((n) => n.endsWith(".yml"))
    .sort()) {
    const file = `templates/${name}`;
    const text = renderTemplate(readFileSync(join(root, file), "utf8"), {
      sha,
      version,
      branch: "main",
    });
    problems.push(...checkWorkflow(file, text, WRITE_ALLOWLIST, { release: true }));
    problems.push(...pinProblems(file, text, sha, version));
  }
  return problems;
}

/**
 * Step 2: `init --github` from the packed tarball in a scratch repository.
 * @param {string} tarball
 * @param {string} sha
 * @param {string} version
 */
export function tarballProblems(tarball, sha, version) {
  const work = mkdtempSync(join(tmpdir(), "wf-release-pins-"));
  try {
    const pkg = join(work, "pkg");
    mkdirSync(pkg);
    execFileSync("tar", ["-xzf", tarball, "-C", pkg]);
    const repo = join(work, "repo");
    mkdirSync(repo);
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "release",
      GIT_AUTHOR_EMAIL: "release@invalid",
      GIT_COMMITTER_NAME: "release",
      GIT_COMMITTER_EMAIL: "release@invalid",
    };
    /** @param {string[]} args */
    const git = (args) => execFileSync("git", args, { cwd: repo, env, stdio: "ignore" });
    git(["init", "-q", "-b", "main"]);
    git(["commit", "-q", "--allow-empty", "-m", "scratch"]);
    git(["remote", "add", "origin", "https://github.com/acme/scratch.git"]);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const run = spawnSync(
      process.execPath,
      [join(pkg, "package", "bin", "wouldfail.cjs"), "init", "--github"],
      {
        cwd: repo,
        env,
        encoding: "utf8",
      },
    );
    const problems = [];
    if (run.status !== 0) {
      problems.push(`init --github exited ${run.status}: ${(run.stderr ?? "").trim().slice(-300)}`);
      return problems;
    }
    if (/development build/.test(run.stderr ?? "")) {
      problems.push("init --github says this is a development build (no WOULDFAIL_ACTION_SHA)");
    }
    const file = ".github/workflows/wouldfail.yml";
    const text = readFileSync(join(repo, file), "utf8");
    problems.push(...pinProblems(`init --github ${file}`, text, sha, version));
    problems.push(
      ...checkWorkflow("templates/wouldfail.yml", text, WRITE_ALLOWLIST, { release: true }).map(
        (p) => `init --github output: ${p}`,
      ),
    );
    return problems;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({
    options: { sha: { type: "string" }, version: { type: "string" }, tarball: { type: "string" } },
  });
  const sha = values.sha ?? "";
  const version = values.version ?? "";
  const problems = [];
  if (!HEX40.test(sha) || /^0+$/.test(sha)) {
    problems.push(`--sha "${sha}" is not a release commit SHA`);
  } else {
    problems.push(...templateProblems(sha, version));
    if (values.tarball !== undefined) {
      problems.push(...tarballProblems(values.tarball, sha, version));
    }
  }
  const scope = values.tarball === undefined ? "templates" : "templates and init --github";
  process.exitCode = finish(
    "check-release-pins",
    problems,
    problems.length === 0 ? [`${scope} pin ${sha} # v${version}`] : [],
  );
}
