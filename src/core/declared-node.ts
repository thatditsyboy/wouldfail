/**
 * WF-W209 (owner ruling on N-PM-9, 2026-12-22): wouldfail runs JS tests on its own Node, so a
 * change that moves the project's declared Node does not make the run unmeasurable. When the
 * change makes a declaration exclude the Node that ran the tests, the report carries a notice
 * (never a failure): "measured on Node 24.x, but this change declares 16; set node-version to
 * match". A declaration the base already had that excludes it stays silent.
 *
 * Declarations read at the repository root: `engines.node` in package.json, `.nvmrc`,
 * `.node-version` and the `nodejs`/`node` line of `.tool-versions`. A range this small matcher
 * cannot read (`lts/*`, hyphen ranges, aliases) is "cannot tell" and never warns.
 */

export type Version = readonly [number, number, number];

/** The declaration files, in the order a notice names them. */
export const NODE_DECLARATIONS = ["package.json", ".nvmrc", ".node-version", ".tool-versions"];

export interface Declared {
  readonly file: string;
  readonly spec: string;
}

export function parseVersion(text: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
}

const cmp = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** A partial version (`16`, `16.x`, `v16.2`, `*`): the given parts, null for a wildcard. */
function partial(text: string): Array<number | null> | null {
  const t = text.replace(/^v/, "");
  if (t === "" || t === "*" || t === "x" || t === "X") {
    return [];
  }
  const parts = t.split(".");
  if (parts.length > 3) {
    return null;
  }
  const out: Array<number | null> = [];
  for (const p of parts) {
    if (p === "x" || p === "X" || p === "*") {
      out.push(null);
    } else if (/^\d+$/.test(p)) {
      out.push(Number(p));
    } else {
      return null;
    }
  }
  return out;
}

/** The [low, high) bounds of a partial version: `16` = [16.0.0, 17.0.0). */
function bounds(parts: ReadonlyArray<number | null>): [Version, Version | null] {
  const known: number[] = [];
  for (const p of parts) {
    if (p === null) {
      break;
    }
    known.push(p);
  }
  const low: Version = [known[0] ?? 0, known[1] ?? 0, known[2] ?? 0];
  if (known.length === 0) {
    return [low, null];
  }
  if (known.length === 3) {
    return [low, [low[0], low[1], low[2] + 1]];
  }
  const high = [...known];
  high[high.length - 1] = (high[high.length - 1] ?? 0) + 1;
  return [low, [high[0] ?? 0, high[1] ?? 0, 0]];
}

/** One comparator: true, false, or null when it cannot be read. */
function comparator(v: Version, token: string): boolean | null {
  const m = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token);
  if (m === null) {
    return null;
  }
  const op = m[1] ?? "";
  const parts = partial(m[2] ?? "");
  if (parts === null) {
    return null;
  }
  const [low, high] = bounds(parts);
  switch (op) {
    case "":
    case "=":
      return cmp(v, low) >= 0 && (high === null || cmp(v, high) < 0);
    case ">=":
      return cmp(v, low) >= 0;
    case ">":
      return high === null ? false : cmp(v, high) >= 0;
    case "<":
      return cmp(v, low) < 0;
    case "<=":
      return high === null || cmp(v, high) < 0;
    case "^": {
      const top: Version | null =
        low[0] > 0 ? [low[0] + 1, 0, 0] : low[1] > 0 ? [0, low[1] + 1, 0] : null;
      return cmp(v, low) >= 0 && (top === null || cmp(v, top) < 0);
    }
    case "~": {
      const top: Version = parts.length >= 2 ? [low[0], low[1] + 1, 0] : [low[0] + 1, 0, 0];
      return cmp(v, low) >= 0 && cmp(v, top) < 0;
    }
  }
  return null;
}

/** Whether `v` satisfies a semver range (`>=18`, `^20 || ^22`, `16.x`); null = cannot tell. */
export function satisfies(v: Version, range: string): boolean | null {
  const alternatives = range.trim().split("||");
  let unknown = false;
  for (const alt of alternatives) {
    const tokens = alt
      .trim()
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1")
      .split(/\s+/)
      .filter((t) => t !== "");
    if (tokens.length === 0 || tokens.includes("-")) {
      unknown = true;
      continue;
    }
    let all: boolean | null = true;
    for (const token of tokens) {
      const r = comparator(v, token);
      if (r === null) {
        all = null;
        break;
      }
      if (!r) {
        all = false;
        break;
      }
    }
    if (all === true) {
      return true;
    }
    if (all === null) {
      unknown = true;
    }
  }
  return unknown ? null : false;
}

/** The declared Node of one file's bytes, or null. */
export function declaredIn(file: string, bytes: Buffer | undefined): string | null {
  if (bytes === undefined) {
    return null;
  }
  const text = bytes.toString("utf8");
  if (file === "package.json") {
    try {
      const pkg = JSON.parse(text) as { engines?: { node?: unknown } };
      return typeof pkg.engines?.node === "string" ? pkg.engines.node.trim() : null;
    } catch {
      return null;
    }
  }
  if (file === ".tool-versions") {
    const line = text.split("\n").find((l) => /^\s*(nodejs|node)\s+/.test(l));
    return line === undefined ? null : (line.trim().split(/\s+/)[1] ?? null);
  }
  const first = text.split("\n")[0]?.trim() ?? "";
  return first === "" ? null : first;
}

/**
 * The WF-W209 notice text, or null: the first declaration the change altered so that it excludes
 * `running` while the base's (if any) did not.
 */
export function declaredNodeNotice(
  base: ReadonlyMap<string, Buffer>,
  head: ReadonlyMap<string, Buffer>,
  running: Version,
): string | null {
  for (const file of NODE_DECLARATIONS) {
    const before = declaredIn(file, base.get(file));
    const after = declaredIn(file, head.get(file));
    if (after === null || after === before || satisfies(running, after) !== false) {
      continue;
    }
    if (before !== null && satisfies(running, before) === false) {
      continue;
    }
    const shown = after.replace(/[^\x20-\x7e]/g, "").slice(0, 40);
    return `measured on Node ${running[0]}.x, but this change declares ${shown} in ${file}; set node-version to match`;
  }
  return null;
}
