/**
 * Python source text for the planner (N-W40-4, P4-W5): the stored bytes decoded by their PEP 263
 * cookie, and the mapping from the helper's byte offsets (in the file's own encoding) to offsets
 * in that text. The planner keeps the helper's exact bytes for the splice (`Candidate.bytes`), so
 * the text only places a mutant on a line and column and shows it; a codec we can only measure
 * (not name each character of) still gives exact lines and columns.
 */
import { canonicalCodec, pythonCookie } from "../../scope/py-encoding.ts";

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** CPython codec name → WHATWG label, where the two agree on every byte CPython accepts. */
const WHATWG: Readonly<Record<string, string>> = {
  iso8859_2: "iso-8859-2",
  iso8859_3: "iso-8859-3",
  iso8859_4: "iso-8859-4",
  iso8859_5: "iso-8859-5",
  iso8859_6: "iso-8859-6",
  iso8859_7: "iso-8859-7",
  iso8859_8: "iso-8859-8",
  iso8859_10: "iso-8859-10",
  iso8859_13: "iso-8859-13",
  iso8859_14: "iso-8859-14",
  iso8859_15: "iso-8859-15",
  iso8859_16: "iso-8859-16",
  koi8_r: "koi8-r",
  koi8_u: "koi8-u",
  mac_roman: "macintosh",
  cp1250: "windows-1250",
  cp1251: "windows-1251",
  cp1252: "windows-1252",
  cp1253: "windows-1253",
  cp1254: "windows-1254",
  cp1255: "windows-1255",
  cp1256: "windows-1256",
  cp1257: "windows-1257",
  cp1258: "windows-1258",
  cp874: "windows-874",
};

/** Multi-byte codecs: one character can take several bytes. */
const MULTI: Readonly<Record<string, string>> = {
  shift_jis: "shift_jis",
  cp932: "shift_jis",
  euc_jp: "euc-jp",
  gbk: "gbk",
  gb2312: "gbk",
  gb18030: "gb18030",
  big5: "big5",
  euc_kr: "euc-kr",
};

export interface PythonSource {
  readonly text: string;
  readonly bomBytes: number;
  /** The codec the text was decoded with (CPython's canonical name). */
  readonly codec: string;
  /** Text offset (UTF-16 units) of a byte offset of the stored file, BOM included. */
  readonly textOffset: (byte: number) => number;
}

function utf8Offsets(body: Buffer, bom: number): (byte: number) => number {
  // A prefix sum over lead bytes: 4-byte sequences are two UTF-16 units, continuations none.
  const units = new Uint32Array(body.length + 1);
  for (let i = 0; i < body.length; i++) {
    const b = body[i] as number;
    const width = b < 0x80 || (b >= 0xc0 && b < 0xf0) ? 1 : b >= 0xf0 ? 2 : 0;
    units[i + 1] = (units[i] as number) + width;
  }
  return (byte) => units[Math.min(Math.max(byte - bom, 0), body.length)] as number;
}

/** Decodes Python source as the interpreter would read it (declared codec, else UTF-8). */
export function decodePython(bytes: Buffer): PythonSource {
  const { name } = pythonCookie(bytes);
  const declared = name === null ? "utf_8" : (canonicalCodec(name) ?? "utf_8");
  const bom = bytes.subarray(0, 3).equals(UTF8_BOM) ? 3 : 0;
  const body = bytes.subarray(bom);
  if (declared === "utf_8" || declared === "ascii") {
    return {
      text: body.toString("utf8"),
      bomBytes: bom,
      codec: declared,
      textOffset: utf8Offsets(body, bom),
    };
  }
  const multi = MULTI[declared];
  if (multi !== undefined) {
    const decoder = new TextDecoder(multi);
    return {
      text: decoder.decode(body),
      bomBytes: bom,
      codec: declared,
      textOffset: (byte) => decoder.decode(body.subarray(0, Math.max(byte - bom, 0))).length,
    };
  }
  // Single-byte codecs: one byte, one BMP character. A codec WHATWG does not name is shown as
  // Latin-1, which keeps every offset exact; only the displayed characters can differ.
  const label = WHATWG[declared];
  const text = label === undefined ? body.toString("latin1") : new TextDecoder(label).decode(body);
  return {
    text,
    bomBytes: bom,
    codec: declared,
    textOffset: (byte) => Math.min(Math.max(byte - bom, 0), body.length),
  };
}
