/**
 * Line diff between the base and head text of one file (Myers, O((N+M)·D) time, O(D²) memory).
 * The rules use it to tell added head lines from unchanged ones (02 §2.10: a finding needs the
 * offending construct on an added line) and to anchor a removal on a head line.
 */

const MAX_LINES = 100_000;
const MAX_EDITS = 2_000;

/** Rules never run a pattern over more than this many characters of one line (TC-TMP-014). */
export const MAX_LINE_CHARS = 10_000;

/** `text` split on `\n`, each line cut to MAX_LINE_CHARS; line numbers are unchanged. */
export function rawLines(text: string): string[] {
  return text.split("\n").map((l) => (l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) : l));
}

export interface LineDiff {
  /** Head lines (1-based) that are insertions. */
  readonly added: ReadonlySet<number>;
  /** Base lines (1-based) that are deletions. */
  readonly removed: ReadonlySet<number>;
  /** The head line a removed base line is anchored at (02 §2.10 "hunk head anchor"). */
  anchor(baseLine: number): number;
}

export function splitLines(text: string): string[] {
  const lines = rawLines(text);
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

function everything(base: number, head: number): LineDiff {
  return {
    added: new Set(Array.from({ length: head }, (_, i) => i + 1)),
    removed: new Set(Array.from({ length: base }, (_, i) => i + 1)),
    anchor: () => 1,
  };
}

interface Round {
  readonly d: number;
  readonly v: Int32Array;
}

const at = (round: Round, k: number): number => round.v[k + round.d + 1] ?? 0;

/** Forward pass. Each round keeps the frontier `v[-d-1 .. d+1]` it started from. */
function forward(a: readonly string[], b: readonly string[]): Round[] | null {
  const n = a.length;
  const m = b.length;
  let previous: Round = { d: 0, v: new Int32Array(3) };
  const rounds: Round[] = [];
  for (let d = 0; d <= Math.min(n + m, MAX_EDITS); d++) {
    rounds.push(previous);
    const v = new Int32Array(2 * d + 3);
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && at(previous, k - 1) < at(previous, k + 1));
      let x = down ? at(previous, k + 1) : at(previous, k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + d + 1] = x;
      if (x >= n && y >= m) {
        return rounds;
      }
    }
    previous = { d, v };
  }
  return null;
}

/** Myers line diff; a pathological pair counts every line as changed. */
export function diffLines(baseText: string, headText: string): LineDiff {
  const a = splitLines(baseText);
  const b = splitLines(headText);
  if (a.length + b.length > MAX_LINES) {
    return everything(a.length, b.length);
  }
  const rounds = forward(a, b);
  if (rounds === null) {
    return everything(a.length, b.length);
  }
  const added = new Set<number>();
  const removed = new Set<number>();
  const anchors = new Map<number, number>();
  let x = a.length;
  let y = b.length;
  for (let d = rounds.length - 1; d >= 0; d--) {
    const round = rounds[d] as Round;
    const k = x - y;
    const down = k === -d || (k !== d && at(round, k - 1) < at(round, k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(round, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
    }
    if (d > 0) {
      if (down) {
        added.add(prevY + 1);
      } else {
        removed.add(prevX + 1);
        anchors.set(prevX + 1, Math.max(1, Math.min(prevY + 1, b.length)));
      }
    }
    x = prevX;
    y = prevY;
  }
  return { added, removed, anchor: (line) => anchors.get(line) ?? 1 };
}
