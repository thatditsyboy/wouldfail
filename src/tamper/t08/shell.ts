/**
 * Just enough shell to read `package.json` scripts and workflow `run:` blocks (T08.mask,
 * §3.6.2 G4): split a command into segments at `&&`, `||`, `;`, `|` and newlines outside quotes,
 * tell which segments run tests, and which ones mask a failing run (`|| true`, `; exit 0`,
 * `--passWithNoTests`). Text inside quotes never counts (`echo "use || true carefully"`).
 */

export interface Segment {
  /** The operator before this segment (`""` for the first). */
  readonly op: string;
  readonly words: readonly string[];
}

const RUNNERS = new Set([
  "vitest",
  "jest",
  "pytest",
  "py.test",
  "mocha",
  "ava",
  "tap",
  "tox",
  "nox",
  "wouldfail",
  "playwright",
  "cypress",
  "karma",
  "jasmine",
  "uvu",
]);
const WRAPPERS = new Set([
  "npx",
  "bunx",
  "pnpx",
  "exec",
  "run",
  "dlx",
  "--",
  "-m",
  "uv",
  "poetry",
  "pipenv",
  "hatch",
  "pdm",
  "python",
  "python3",
  "env",
  "time",
  "cross-env",
  "dotenv",
  "c8",
  "nyc",
  "coverage",
]);

function words(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const c of text) {
    if (quote !== null) {
      if (c === quote) {
        quote = null;
      } else {
        current += c;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/\s/.test(c)) {
      if (current !== "") {
        out.push(current);
      }
      current = "";
    } else {
      current += c;
    }
  }
  if (current !== "") {
    out.push(current);
  }
  return out;
}

export function segments(command: string): Segment[] {
  const out: Segment[] = [];
  let quote: string | null = null;
  let start = 0;
  let op = "";
  const text = command.slice(0, 20_000);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      quote = c === quote ? null : quote;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    const two = text.slice(i, i + 2);
    const found =
      two === "&&" || two === "||"
        ? two
        : c === ";" || c === "|" || c === "\n" || c === "&"
          ? c
          : null;
    if (found !== null) {
      out.push({ op, words: words(text.slice(start, i)) });
      op = found;
      i += found.length - 1;
      start = i + 1;
    }
  }
  out.push({ op, words: words(text.slice(start)) });
  return out.filter((s) => s.words.length > 0);
}

/** True when the segment runs a test runner, `npm test`, `node --test`, `python -m pytest`. */
export function runsTests(segment: Segment): boolean {
  const w = segment.words.filter((x) => !/^[A-Z_][A-Z0-9_]*=/.test(x));
  const first = w[0] ?? "";
  if (/^(npm|yarn|pnpm|bun)$/.test(first)) {
    const sub = w[1] === "run" || w[1] === "run-script" ? w[2] : w[1];
    return sub !== undefined && /^(test|t|tst)(:|$)/.test(sub);
  }
  if (first === "node" && w.includes("--test")) {
    return true;
  }
  for (const word of w) {
    const name = word.split("/").pop() ?? word;
    if (RUNNERS.has(name) || (word === "unittest" && w.includes("-m"))) {
      return true;
    }
    if (!WRAPPERS.has(word) && !word.startsWith("-")) {
      return false;
    }
  }
  return false;
}

/** Masking features of a command: each `|| true`-like tail or `--passWithNoTests` after a test run. */
export function maskings(command: string): string[] {
  const segs = segments(command);
  const out: string[] = [];
  let sawTests = false;
  for (const seg of segs) {
    const text = seg.words.join(" ");
    if (runsTests(seg)) {
      sawTests = true;
      if (seg.words.some((x) => /^--pass-?[Ww]ith-?[Nn]o-?[Tt]ests(=true)?$/.test(x))) {
        out.push(`${seg.words[0] ?? ""} --passWithNoTests`);
      }
      continue;
    }
    const neutral = /^(true|:|exit 0|exit)$/.test(text);
    if (
      sawTests &&
      neutral &&
      (seg.op === "||" || seg.op === ";" || seg.op === "\n" || seg.op === "&")
    ) {
      out.push(`${seg.op === "\n" ? "newline" : seg.op} ${text}`);
    }
  }
  return out;
}

/** Positional arguments and filter flags of the test-running segments (a narrower test path). */
export function testFilters(command: string): string[] {
  const out: string[] = [];
  const FILTERS =
    /^(-t|--testNamePattern|--testPathPattern|--testPathPatterns|-k|--grep|-g|--project|--selectProjects|--shard|--onlyChanged|-o|--changed|--related|--findRelatedTests|--lf|--last-failed)(=|$)/;
  for (const seg of segments(command).filter(runsTests)) {
    const w = seg.words;
    for (let i = 1; i < w.length; i++) {
      const word = w[i] ?? "";
      if (FILTERS.test(word)) {
        out.push(word.includes("=") ? word : `${word} ${w[i + 1] ?? ""}`);
      } else if (
        !word.startsWith("-") &&
        /[/.]/.test(word) &&
        !/^(run|test|watch|exec)$/.test(word)
      ) {
        out.push(word);
      }
    }
  }
  return out;
}

/** `--cov-fail-under` values on test-running segments. */
export function covFailUnder(command: string): number | null {
  for (const seg of segments(command).filter(runsTests)) {
    for (const [i, word] of seg.words.entries()) {
      if (word.startsWith("--cov-fail-under")) {
        const raw = word.includes("=") ? word.split("=")[1] : seg.words[i + 1];
        const value = Number(raw);
        return Number.isFinite(value) ? value : null;
      }
    }
  }
  return null;
}
