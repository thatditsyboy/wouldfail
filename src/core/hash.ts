/**
 * Content hashes for sampling, seeds and fingerprints (02 §2.4.3, §2.4.4). SHA-256 only, so
 * every value is the same on every platform and Node version.
 */
import { createHash } from "node:crypto";

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * `H(seed, key)`: the first 8 bytes of SHA-256 over `"<seed>\0<key>"`, as a big-endian unsigned
 * integer (02 §2.4.3 step 4). Used to order candidates and lines deterministically.
 */
export function seededHash(seed: number, key: string): bigint {
  const digest = createHash("sha256").update(`${seed}\0${key}`, "utf8").digest();
  return digest.readBigUInt64BE(0);
}

/** Orders two seeded hashes ascending. */
export function compareHashes(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The default seed (02 §2.4.3 step 5, TC-MUT-042, coordinator ruling OQ-03):
 * `uint32(H("wouldfail-seed-v1" ‖ baseTree ‖ headTree ‖ Σ sorted(path, sha256(content))))`.
 *
 * Encoding, fixed here so the value is reproducible from the description: SHA-256 over the UTF-8
 * text `wouldfail-seed-v1\0<baseTree>\0<headTree>` followed by `\0<path>\0<sha256 hex of
 * content>` for each in-scope file in byte-wise path order; the first 8 bytes as a big-endian
 * integer, reduced modulo 2^32. `files` must already be sorted by `comparePaths`.
 */
export function deriveSeed(
  baseTree: string,
  headTree: string,
  files: ReadonlyArray<{ readonly path: string; readonly content: Buffer }>,
): number {
  const hash = createHash("sha256").update(`wouldfail-seed-v1\0${baseTree}\0${headTree}`, "utf8");
  for (const file of files) {
    hash.update(`\0${file.path}\0${sha256Hex(file.content)}`, "utf8");
  }
  return Number(hash.digest().readBigUInt64BE(0) % 0x1_0000_0000n);
}
