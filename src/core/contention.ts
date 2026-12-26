/**
 * Signs that a failure came from contention between parallel runs, not from the mutant (PLAN §4.1
 * M-08): such a kill gets one serial re-run in a quiet worker. The one place this list lives; the
 * child's output tail and the classifier both use it. Node errno names and the Python texts for
 * the same errors (py-canary-reserve 455afa3).
 */
const MARKERS: readonly string[] = [
  "EADDRINUSE",
  "ECONNREFUSED",
  "ENOSPC",
  "EMFILE",
  "Address already in use",
  "Connection refused",
  "No space left on device",
  "Too many open files",
  "database is locked",
  "database table is locked",
];

export const CONTENTION_PATTERN = new RegExp(MARKERS.join("|"));

/** Longest marker, so a streaming scan keeps this many bytes minus one across chunk edges. */
export const CONTENTION_MARKER_MAX = Math.max(...MARKERS.map((m) => m.length));
