// REL-10 workflow lockfile. `gh actions-lock` (github/gh-actions-lock) expects tag refs in
// `uses:`, while REL-10 and zizmor require full-SHA pins. This script bridges the two: it copies
// .github/workflows into a temp root with each `owner/repo@<sha> # vX.Y.Z` written as
// `owner/repo@vX.Y.Z`, runs `gh actions-lock` there, and copies the lockfile back.
//   node scripts/lock-actions.mjs            regenerate .github/workflows/actions.lock
//   node scripts/lock-actions.mjs --verify   online check: every tag still resolves to the locked
//                                            commit (catches moved tags and impostor commits)
// `npm run check:actions` then checks offline that every SHA pin matches its lockfile entry.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKFILE } from "./check-actions.mjs";
import { finish, isMain, ROOT } from "./lib/common.mjs";

/**
 * Rewrites SHA pins with a version comment to the tag the comment names.
 * @param {string} content
 */
export function toTagRefs(content) {
  return content.replace(
    /^(\s*(?:-\s+)?uses:\s*)([^@\s#]+)@[0-9a-f]{40}\s+#\s*(v\d+(?:\.\d+){0,2})\b.*$/gm,
    "$1$2@$3",
  );
}

function main() {
  const verify = process.argv.includes("--verify");
  const workflowsDir = join(ROOT, ".github", "workflows");
  const temp = mkdtempSync(join(tmpdir(), "wf-lock-"));
  try {
    const tempWorkflows = join(temp, ".github", "workflows");
    mkdirSync(tempWorkflows, { recursive: true });
    for (const name of readdirSync(workflowsDir).filter((n) => /\.ya?ml$/.test(n))) {
      writeFileSync(
        join(tempWorkflows, name),
        toTagRefs(readFileSync(join(workflowsDir, name), "utf8")),
      );
    }
    const lock = join(ROOT, LOCKFILE);
    if (existsSync(lock)) {
      copyFileSync(lock, join(temp, LOCKFILE));
    }
    const args = verify
      ? ["actions-lock", "--verify", "--no-interactive"]
      : ["actions-lock", "--no-interactive"];
    execFileSync("gh", args, {
      cwd: temp,
      env: { ...process.env, GH_ACTIONS_LOCK_REPO_ROOT: temp },
      stdio: "inherit",
    });
    if (!verify) {
      copyFileSync(join(temp, LOCKFILE), lock);
    }
    return finish("lock-actions", [], [verify ? "lockfile verified online" : `wrote ${LOCKFILE}`]);
  } catch (error) {
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
    return finish("lock-actions", [`gh actions-lock failed: ${message}`]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
