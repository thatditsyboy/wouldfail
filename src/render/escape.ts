/**
 * The single escape module (02 A13, §2.12; SEC-10..SEC-15, SEC-55). Every untrusted string
 * (paths, test and function names, snippets, messages) passes through this module with the
 * channel it is written to. The six channels of 02 §2.12 are `terminal`, `json`,
 * `markdown-code-span`, `markdown-fence`, `workflow-command` and `agent-data-block`; the channel
 * helpers live in `escape-markdown.ts`, `escape-workflow.ts` and `escape-agent.ts`, which share
 * the hygiene below. No other module builds markdown, workflow commands, terminal or agent text
 * from untrusted strings (TC-SEC-109, enforced by scripts/check-source.mjs).
 *
 * SEC-13 for every channel: NFC first; C0 and C1 controls (and DEL) are never emitted raw; every
 * format (Cf) character and the other invisible fillers are shown visibly as `\u{202E}`; lone
 * surrogates become U+FFFD. Removing ESC removes every CSI and OSC sequence with it (SEC-14).
 */

export type Channel =
  | "terminal"
  | "json"
  | "markdown-code-span"
  | "markdown-fence"
  | "workflow-command"
  | "agent-data-block";

export const CHANNELS: readonly Channel[] = [
  "terminal",
  "json",
  "markdown-code-span",
  "markdown-fence",
  "workflow-command",
  "agent-data-block",
];

/** SEC-12 length caps by kind of value, plus the SEC-55 agent caps. */
export const CAPS = {
  path: 200,
  name: 120,
  message: 500,
  line: 160,
  /** Test names listed per survivor (SEC-12). */
  testNames: 5,
  /** Lines in one snippet (SEC-12). */
  snippetLines: 3,
  /** The whole PR comment (SEC-12, FR-53). */
  comment: 60_000,
  /** One original/replacement/evidence field in the agent message (03 §2.2). */
  agentField: 80,
  /** A path, with its `:line`, in the agent message, in bytes (BT-16 headroom). */
  agentPath: 80,
  /** A tamper row's fix text in the agent message, in bytes (BT-16 headroom). */
  agentFix: 100,
  /** A function name in the agent message (03 §2.2). */
  agentFunction: 60,
  /** The whole agent message (FR-52, SEC-55). */
  agent: 8_000,
} as const;

const ELLIPSIS = "…";

function isControl(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/**
 * Characters that change what a reader sees without being seen (SEC-13 as amended by P6-W2):
 * every format character (general category Cf: bidi controls, zero-width characters, soft hyphen,
 * the BOM, tag characters U+E0000..E007F, invisible operators, interlinear annotation), the
 * variation selectors, the combining grapheme joiner, the Hangul fillers and the line and
 * paragraph separators, and every other default-ignorable code point (Khmer inherent vowels,
 * Mongolian free variation selectors). Each is shown as `\u{...}`, never applied.
 */
/** Cf, and every default-ignorable code point (U+17B4, U+17B5, U+180B..180F, ...; review dm1). */
const FORMAT = /^(?:\p{Cf}|\p{Default_Ignorable_Code_Point})$/u;
/** Invisible code points outside Cf, as inclusive ranges. */
const FILLERS: ReadonlyArray<readonly [number, number]> = [
  [0x034f, 0x034f], // combining grapheme joiner
  [0x115f, 0x1160], // Hangul choseong and jungseong fillers
  [0x180e, 0x180e], // Mongolian vowel separator (Cf only since Unicode 6.3)
  [0x2028, 0x2029], // line and paragraph separators
  [0x3164, 0x3164], // Hangul filler
  [0xfe00, 0xfe0f], // variation selectors
  [0xffa0, 0xffa0], // halfwidth Hangul filler
  [0xe0100, 0xe01ef], // variation selectors supplement
];

export function isInvisible(code: number): boolean {
  return (
    FILLERS.some(([low, high]) => code >= low && code <= high) ||
    FORMAT.test(String.fromCodePoint(code))
  );
}

/** Fast path: printable ASCII needs no change in any channel (NFC, controls, invisibles). */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

const visible = (code: number) => `\\u{${code.toString(16).toUpperCase()}}`;

/**
 * SEC-13 hygiene. `newlines: "keep"` keeps `\n` (multi-line snippets); every other control becomes
 * a space in the terminal channel. In every other channel `\t`, `\r` and `\n` become a space
 * (SEC-10 step 3) and the other controls are dropped (invariant 7: no C0/C1 control in any string
 * field).
 */
export function sanitize(
  text: string,
  channel: Channel,
  newlines: "keep" | "flatten" = "flatten",
): string {
  if (PRINTABLE_ASCII.test(text)) {
    return text;
  }
  let out = "";
  for (const char of text.normalize("NFC")) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) {
      out += "�";
    } else if (char === "\n" && newlines === "keep") {
      out += "\n";
    } else if (isControl(code)) {
      out += channel === "terminal" || char === "\t" || char === "\n" || char === "\r" ? " " : "";
    } else if (isInvisible(code)) {
      out += visible(code);
    } else {
      out += char;
    }
  }
  return out;
}

/** At most `max` characters (code points); a longer text keeps its start and ends with `…`. */
export function cap(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  // Walk code points without copying the string; cut after max - 1 of them when there are more.
  let index = 0;
  let count = 0;
  let cut = 0;
  while (index < text.length) {
    if (count === max - 1) {
      cut = index;
    }
    if (count === max) {
      return `${text.slice(0, cut)}${ELLIPSIS}`;
    }
    index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
    count += 1;
  }
  return text;
}

/** Sanitise, then cap: the one call reporters make for an untrusted value. */
export function escapeText(text: string, channel: Channel, max: number = CAPS.message): string {
  return cap(sanitize(text, channel), max);
}

/** A multi-line snippet for the terminal: each line sanitised and capped, at most 3 lines. */
export function escapeLines(
  text: string,
  channel: Channel,
  maxLines: number = CAPS.snippetLines,
): string[] {
  return sanitize(text, channel, "keep")
    .split("\n")
    .slice(0, maxLines)
    .map((line) => cap(line, CAPS.line));
}

/** East Asian Wide and Fullwidth blocks, and the wide emoji blocks: two terminal columns. */
const WIDE: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

/** Terminal columns of one code point: 0 for combining marks, 2 for wide characters (FR-104). */
export function charColumns(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x300) {
    return 1;
  }
  if (ZERO_WIDTH.test(char)) {
    return 0;
  }
  return WIDE.some(([low, high]) => code >= low && code <= high) ? 2 : 1;
}

/** Terminal columns of a sanitised text (FR-104, review m4); printable ASCII is one each. */
export function columns(text: string): number {
  if (PRINTABLE_ASCII.test(text)) {
    return text.length;
  }
  let total = 0;
  for (const char of text) {
    total += charColumns(char);
  }
  return total;
}

/** Code points, so callers can cap and measure as the caps do. */
export function length(text: string): number {
  return [...text].length;
}

/**
 * GitHub's runner treats any log line whose first non-blank characters are `::` as a workflow
 * command, and its legacy parser looks for `##[` anywhere in a line (SEC-15). Text printed to
 * stdout or stderr in Action mode is a log line, so a report line may never start with `::` and may
 * never hold `##[`: the first character of each is shown as a visible escape instead. Everything
 * else is unchanged. The one function for every plain log line (review m10).
 */
export function neutralizeCommands(text: string): string {
  // `\s`: the runner trims every Unicode space before it looks for `::`.
  return text.replace(/^(\s*)::/gm, "$1\\u{3A}:").replace(/##\[/g, "\\u{23}#[");
}
