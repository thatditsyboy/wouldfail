/**
 * P8-W7 / P8-W8 (PLAN §3.6.24, P8-25): `--disable-sigusr1` goes only on Node processes wouldfail
 * starts with its own Node (22.18 or newer, which always has the flag), so a test cannot open the
 * inspector in them by sending SIGUSR1. A test runner on the project's own `node` gets no extra
 * flag; it only loses inspector flags from `NODE_OPTIONS` (env allowlist).
 */
export const DISABLE_SIGUSR1 = "--disable-sigusr1";

/** The flags to put before a Node child's own arguments. */
export function nodeChildFlags(
  node: string,
  ownNode: string,
  realpath: (path: string) => string | null,
): readonly string[] {
  return (realpath(node) ?? node) === (realpath(ownNode) ?? ownNode) ? [DISABLE_SIGUSR1] : [];
}
