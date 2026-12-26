/**
 * Inputs to generation that do not depend on a language: the default seed (02 §2.4.3 step 5),
 * the SEC-34 changed-line cap and source decoding.
 */
import { deriveSeed } from "../core/hash.ts";
import { comparePaths } from "../core/paths.ts";
import type { ScopedFile } from "../core/types.ts";

/**
 * SEC-34 / TC-DIF-017 as amended by P2-W2: above this many changed lines **with candidates**,
 * candidate lines are kept round-robin per file (see `sampleLineFirst`).
 */
export const MAX_CHANGED_LINES = 3000;

/**
 * The derived seed: the base and head trees plus the head content of every in-scope file
 * (source, test and config roles; skipped files are not inputs), so editing a test resamples
 * (TC-DET-008). The head tree is part of it by coordinator ruling OQ-03; for a working-tree
 * range it is the tree of HEAD, and uncommitted edits enter through the content digests.
 */
export function defaultSeed(
  files: readonly ScopedFile[],
  readHead: (paths: readonly string[]) => ReadonlyMap<string, Buffer>,
  trees: { baseTree(): string; headTree(): string },
): number {
  const paths = files.map((f) => f.path).sort(comparePaths);
  const bytes = readHead(paths);
  const contents = paths.flatMap((path) => {
    const content = bytes.get(path);
    return content === undefined ? [] : [{ path, content }];
  });
  return deriveSeed(trees.baseTree(), trees.headTree(), contents);
}

/** UTF-8 text without a BOM, and the BOM's byte length (columns count from after it). */
export function decodeSource(bytes: Buffer): { text: string; bomBytes: number } {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return { text: bytes.subarray(bom ? 3 : 0).toString("utf8"), bomBytes: bom ? 3 : 0 };
}
