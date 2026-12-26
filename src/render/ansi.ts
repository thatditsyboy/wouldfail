/**
 * Colour for the pretty reporter (FR-50, SEC-14). Colour is only ever applied by wouldfail around
 * already-sanitised text, and only when the caller enables it (`NO_COLOR`, `FORCE_COLOR` and TTY
 * detection are decided by the CLI, which owns the process). The verdict is always also a word
 * (FR-123), so no meaning rests on colour.
 */

export type Tone = "red" | "yellow" | "green" | "grey" | "bold";

const CODES: Readonly<Record<Tone, readonly [number, number]>> = {
  red: [31, 39],
  yellow: [33, 39],
  green: [32, 39],
  grey: [90, 39],
  bold: [1, 22],
};

export type Painter = (tone: Tone, text: string) => string;

export function painter(color: boolean): Painter {
  return (tone, text) => {
    if (!color || text.length === 0) {
      return text;
    }
    const [open, close] = CODES[tone];
    return `\u001b[${open}m${text}\u001b[${close}m`;
  };
}
