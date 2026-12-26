// REL-10 workflow lockfile, written by GitHub's own tool `gh actions-lock` (github/gh-actions-lock).
// GitHub looks a full-SHA pin up by the SHA as written, so the lockfile must be keyed by
// `owner/repo@<sha>`; an entry keyed by the tag does not cover it and the run ends in
// startup_failure before any job. This script copies .github/workflows unchanged into a temp root,
// runs `gh actions-lock --no-narrow` there, refuses if the tool changed any workflow, and copies
// only the lockfile back.
//   node scripts/lock-actions.mjs            regenerate .github/workflows/actions.lock
//   node scripts/lock-actions.mjs --verify   online frozen check: the lockfile covers every pin and
//                                            the runner would accept each one
// `npm run check:actions` then checks offline that every SHA pin has its SHA-keyed entry.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKFILE } from "./check-actions.mjs";
import { finish, isMain, ROOT } from "./lib/common.mjs";

function main() {
  const verify = process.argv.includes("--verify");
  const workflowsDir = join(ROOT, ".github", "workflows");
  const temp = mkdtempSync(join(tmpdir(), "wf-lock-"));
  try {
    const tempWorkflows = join(temp, ".github", "workflows");
    mkdirSync(tempWorkflows, { recursive: true });
    const names = readdirSync(workflowsDir).filter((n) => /\.ya?ml$/.test(n));
    for (const name of names) {
      copyFileSync(join(workflowsDir, name), join(tempWorkflows, name));
    }
    const lock = join(ROOT, LOCKFILE);
    if (existsSync(lock)) {
      copyFileSync(lock, join(temp, LOCKFILE));
    }
    const args = verify
      ? ["actions-lock", "--verify", "--no-interactive"]
      : ["actions-lock", "--no-interactive", "--no-narrow"];
    execFileSync("gh", args, {
      cwd: temp,
      env: { ...process.env, GH_ACTIONS_LOCK_REPO_ROOT: temp },
      stdio: "inherit",
    });
    const changed = names.filter(
      (name) =>
        readFileSync(join(tempWorkflows, name), "utf8") !==
        readFileSync(join(workflowsDir, name), "utf8"),
    );
    if (changed.length > 0) {
      return finish("lock-actions", [
        `gh actions-lock rewrote ${changed.join(", ")}; pin those by hand, then run again`,
      ]);
    }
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
