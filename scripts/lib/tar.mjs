// Deterministic ustar archives for the Action release asset `action-dist-<x>.tar.gz` (PLAN §4.3,
// TC-REL-008). Zero runtime dependencies, so this is a minimal writer and a strict reader for the
// one shape we produce: regular files only, sorted by path, mode 0644, uid/gid 0, empty user and
// group names, mtime 0. The same tree always gives the same tar bytes on every machine.
//
// gzip output is pinned as far as zlib allows (header mtime 0, OS byte set to 3 = Unix), but the
// deflate stream may differ between zlib builds, so release checks compare the uncompressed tar
// bytes, never the .tar.gz bytes.
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;
const MODE = 0o644;
export const FIXED_MTIME = 0;
/** Upper bound for an uncompressed asset; the real one is a few MiB. */
export const MAX_TAR_BYTES = 64 * 1024 * 1024;

/** @typedef {{ path: string, data: Buffer }} TarEntry */

/**
 * A safe, portable archive path: relative POSIX, printable ASCII, no `.`/`..`/empty segments, at
 * most 100 bytes (the ustar name field; we never need the prefix field).
 * @param {string} path
 * @returns {string | null} the problem, or null
 */
export function pathProblem(path) {
  if (!/^[\x21-\x7e]+(?:[\x20-\x7e]*[\x21-\x7e])?$/.test(path)) {
    return `unsupported characters in "${path}"`;
  }
  if (path.length > 100) {
    return `path longer than 100 bytes: "${path}"`;
  }
  if (path.startsWith("/") || path.includes("\\")) {
    return `not a relative POSIX path: "${path}"`;
  }
  if (path.split("/").some((s) => s === "" || s === "." || s === "..")) {
    return `empty, "." or ".." segment in "${path}"`;
  }
  return null;
}

/**
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} length field length, including the trailing NUL
 * @param {number} value
 */
function writeOctal(buf, offset, length, value) {
  buf.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "ascii");
}

/** @param {Buffer} header */
function checksum(header) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  return sum;
}

/**
 * @param {string} path
 * @param {number} size
 */
function header(path, size) {
  const h = Buffer.alloc(BLOCK);
  h.write(path, 0, 100, "ascii");
  writeOctal(h, 100, 8, MODE);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, FIXED_MTIME);
  h.write("0", 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  h.write(`${checksum(h).toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return h;
}

/** @param {readonly TarEntry[]} entries */
function sortedChecked(entries) {
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  for (let i = 0; i < sorted.length; i++) {
    const entry = /** @type {TarEntry} */ (sorted[i]);
    const problem = pathProblem(entry.path);
    if (problem !== null) {
      throw new Error(`tar: ${problem}`);
    }
    if (i > 0 && sorted[i - 1]?.path === entry.path) {
      throw new Error(`tar: duplicate path "${entry.path}"`);
    }
  }
  return sorted;
}

/**
 * The uncompressed archive. Entry order in the input does not matter.
 * @param {readonly TarEntry[]} entries
 * @returns {Buffer}
 */
export function tarFiles(entries) {
  /** @type {Buffer[]} */
  const chunks = [];
  for (const { path, data } of sortedChecked(entries)) {
    chunks.push(header(path, data.length), data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad));
    }
  }
  chunks.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(chunks);
}

/**
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} length
 */
function readOctal(buf, offset, length) {
  const text = buf.toString("ascii", offset, offset + length).replace(/[\0 ]+$/, "");
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`tar: bad octal field at ${offset}`);
  }
  return Number.parseInt(text, 8);
}

/**
 * @param {Buffer} h
 * @param {number} at byte offset of the header, for messages
 */
function parseHeader(h, at) {
  if (readOctal(h, 148, 8) !== checksum(h)) {
    throw new Error(`tar: header checksum mismatch at byte ${at}`);
  }
  if (h.toString("ascii", 257, 265) !== "ustar\x0000" || h.toString("ascii", 156, 157) !== "0") {
    throw new Error(`tar: only ustar regular files are accepted (byte ${at})`);
  }
  if (h.subarray(345, 500).some((b) => b !== 0)) {
    throw new Error(`tar: the prefix field is not used by this format (byte ${at})`);
  }
  const path = h.toString("ascii", 0, 100).replace(/\0+$/, "");
  const problem = pathProblem(path);
  if (problem !== null) {
    throw new Error(`tar: ${problem}`);
  }
  const mode = readOctal(h, 100, 8);
  const mtime = readOctal(h, 136, 12);
  if (mode !== MODE || mtime !== FIXED_MTIME || readOctal(h, 108, 8) + readOctal(h, 116, 8) !== 0) {
    throw new Error(`tar: "${path}" does not have the fixed mode, owner and mtime`);
  }
  return { path, size: readOctal(h, 124, 12) };
}

/**
 * Strict reader for archives `tarFiles` writes. Throws on anything else (other entry types, links,
 * unsafe paths, duplicates, bad checksums, trailing data).
 * @param {Buffer} tar
 * @returns {TarEntry[]}
 */
export function readTar(tar) {
  /** @type {TarEntry[]} */
  const out = [];
  const seen = new Set();
  let at = 0;
  while (at + BLOCK <= tar.length) {
    const h = tar.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) {
      if (tar.subarray(at).some((b) => b !== 0)) {
        throw new Error(`tar: data after the end-of-archive marker (byte ${at})`);
      }
      return out;
    }
    const { path, size } = parseHeader(h, at);
    if (seen.has(path)) {
      throw new Error(`tar: duplicate path "${path}"`);
    }
    seen.add(path);
    const start = at + BLOCK;
    if (start + size > tar.length) {
      throw new Error(`tar: "${path}" is truncated`);
    }
    out.push({ path, data: Buffer.from(tar.subarray(start, start + size)) });
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new Error("tar: missing end-of-archive marker");
}

/**
 * @param {Buffer} tar
 * @returns {Buffer}
 */
export function gzip(tar) {
  const out = gzipSync(tar, { level: 9 });
  // RFC 1952: bytes 4-7 are MTIME (zlib writes 0), byte 9 is OS. zlib builds disagree on OS
  // (macOS writes 19, Linux 3); pin it so the header never depends on the build machine.
  out[9] = 3;
  return out;
}

/**
 * @param {Buffer} gz
 * @returns {Buffer}
 */
export function gunzip(gz) {
  return gunzipSync(gz, { maxOutputLength: MAX_TAR_BYTES });
}
