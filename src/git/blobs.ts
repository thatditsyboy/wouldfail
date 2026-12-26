/**
 * Reading committed content (02 §2.2.1 head materialization, SEC-61 base-ref policy).
 * `ls-tree` resolves paths to (mode, blob) with literal pathspecs; `cat-file --batch` reads blob
 * bytes by SHA, so no path ever travels through a line-based protocol.
 */
import { WouldfailError } from "../core/errors.ts";
import type { Git } from "./exec.ts";
import { isPartialClone, objectFailure, partialCloneError } from "./objects.ts";

export interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly path: string;
}

const CHUNK = 200;

function fail(what: string): (stderr: string) => WouldfailError {
  return (stderr) =>
    new WouldfailError(
      "WF-E401",
      `internal error: git ${what} failed (${stderr.trim().split("\n")[0] ?? ""})`,
    );
}

/** Tree entries at `commit` for exactly these repo-relative paths (absent paths are omitted). */
export function lsTree(git: Git, commit: string, paths: readonly string[]): Map<string, TreeEntry> {
  const out = new Map<string, TreeEntry>();
  for (let i = 0; i < paths.length; i += CHUNK) {
    const chunk = paths.slice(i, i + CHUNK);
    const stdout = git.ok(
      [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        "--full-tree",
        "--end-of-options",
        commit,
        "--",
        ...chunk,
      ],
      fail("ls-tree"),
    );
    for (const record of stdout.toString("utf8").split("\0")) {
      const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(record);
      if (match !== null) {
        const [, mode = "", type = "", sha = "", path = ""] = match;
        out.set(path, { mode, type, sha, path });
      }
    }
  }
  return out;
}

/** Blob bytes by SHA, in one `cat-file --batch` call. */
export function readBlobs(git: Git, shas: readonly string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const unique = [...new Set(shas)];
  if (unique.length === 0) {
    return out;
  }
  const result = git.run(["cat-file", "--batch"], { input: `${unique.join("\n")}\n` });
  if (result.status !== 0) {
    throw objectFailure(git, [], fail("cat-file")(result.stderr));
  }
  const buf = result.stdout;
  let pos = 0;
  for (const sha of unique) {
    const eol = buf.indexOf(10, pos);
    const header = buf.subarray(pos, eol).toString("latin1");
    const match = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
    if (eol === -1 || match === null) {
      // `<sha> missing`: in a partial clone, an object only the promisor remote has (WF-E329).
      if (/ missing$/.test(header) && isPartialClone(git)) {
        throw partialCloneError([], unique.length);
      }
      throw new WouldfailError(
        "WF-E401",
        `internal error: cat-file returned ${JSON.stringify(header.slice(0, 80))}`,
      );
    }
    const size = Number(match[3]);
    out.set(sha, Buffer.from(buf.subarray(eol + 1, eol + 1 + size)));
    pos = eol + 1 + size + 1;
  }
  return out;
}

/** One file's bytes at a commit, or `null` when the path is absent or not a regular file. */
export function readFileAt(git: Git, commit: string, path: string): Buffer | null {
  const entry = lsTree(git, commit, [path]).get(path);
  if (entry === undefined || entry.type !== "blob" || entry.mode === "120000") {
    return null;
  }
  return readBlobs(git, [entry.sha]).get(entry.sha) ?? null;
}
