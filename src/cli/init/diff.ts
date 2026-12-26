/**
 * Line diffs for `init --dry-run` (03 §1.7, TC-INI-019): a new file is shown whole with `+`, a
 * changed file as its changed lines with two lines of context. Files are small (settings, hooks,
 * AGENTS.md), so a plain LCS table is enough; past the size cap the new text is shown whole.
 */

type Op = readonly [" " | "-" | "+", string];

const MAX_CELLS = 4_000_000;
const CONTEXT = 2;

function lines(text: string): string[] {
  const out = text.split("\n");
  if (out.at(-1) === "") {
    out.pop();
  }
  return out;
}

function editScript(a: readonly string[], b: readonly string[]): Op[] {
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  const at = (i: number, j: number): number => table[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push([" ", a[i++] ?? ""]);
      j++;
    } else if (i < a.length && (j === b.length || at(i + 1, j) >= at(i, j + 1))) {
      ops.push(["-", a[i++] ?? ""]);
    } else {
      ops.push(["+", b[j++] ?? ""]);
    }
  }
  return ops;
}

/** The diff body, each line indented by two spaces. */
export function renderDiff(before: string | null, after: string): string[] {
  const b = lines(after);
  if (before === null) {
    return b.map((line) => `  + ${line}`);
  }
  const a = lines(before);
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) {
    return ["  (file too large to diff; new content follows)", ...b.map((line) => `  + ${line}`)];
  }
  const ops = editScript(a, b);
  const near = (k: number): boolean =>
    ops.slice(Math.max(0, k - CONTEXT), k + CONTEXT + 1).some(([kind]) => kind !== " ");
  const out: string[] = [];
  let skipped = false;
  for (const [k, [kind, text]] of ops.entries()) {
    if (near(k)) {
      out.push(`  ${kind} ${text}`);
      skipped = false;
    } else if (!skipped) {
      out.push("  ...");
      skipped = true;
    }
  }
  return out;
}
