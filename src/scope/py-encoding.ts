/**
 * P4-W5 (PLAN §3.6.10): Python source is decoded by its PEP 263 coding cookie before R-WD6 calls
 * it unreadable. A file is "encoding"-unreadable only if it fails to decode in its declared
 * encoding, or in UTF-8 when it declares none. A valid Latin-1 file with a cookie is ordinary
 * source.
 *
 * Cookie detection follows CPython's `tokenize.detect_encoding`: the cookie sits on line 1, or on
 * line 2 when line 1 is blank or a comment; a UTF-8 BOM with any other declared encoding is an
 * error; the name is normalised as `encodings.normalize_encoding` does.
 *
 * Decoding is exact for the single-byte codecs listed here (the undefined bytes come from
 * CPython's tables) and for UTF-8 and ASCII. The CJK codecs go through WHATWG `TextDecoder`,
 * which can differ from CPython at the edges; either way the result is never a pass: a file we
 * accept but Python rejects fails analysis (WF-E322), and the reverse is a visible WF-E319. A
 * declared encoding outside this table is judged by the UTF-8 rule (build notes, proposed ruling).
 */

const COOKIE = /^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)/;
const BLANK_OR_COMMENT = /^[ \t\f]*(?:[#\r\n]|$)/;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Single-byte codecs: canonical name → bytes CPython cannot decode. */
const SINGLE_BYTE: Readonly<Record<string, readonly number[]>> = {
  latin_1: [],
  iso8859_2: [],
  iso8859_3: [0xa5, 0xae, 0xbe, 0xc3, 0xd0, 0xe3, 0xf0],
  iso8859_4: [],
  iso8859_5: [],
  iso8859_6: [
    0xa1, 0xa2, 0xa3, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xab, 0xae, 0xaf, 0xb0, 0xb1, 0xb2, 0xb3,
    0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xbc, 0xbd, 0xbe, 0xc0, 0xdb, 0xdc, 0xdd, 0xde, 0xdf,
    0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd, 0xfe, 0xff,
  ],
  iso8859_7: [0xae, 0xd2, 0xff],
  iso8859_8: [
    0xa1, 0xbf, 0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xcb, 0xcc, 0xcd,
    0xce, 0xcf, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xdb, 0xdc, 0xdd,
    0xde, 0xfb, 0xfc, 0xff,
  ],
  iso8859_9: [],
  iso8859_10: [],
  iso8859_11: [0xdb, 0xdc, 0xdd, 0xde, 0xfc, 0xfd, 0xfe, 0xff],
  iso8859_13: [],
  iso8859_14: [],
  iso8859_15: [],
  iso8859_16: [],
  koi8_r: [],
  koi8_u: [],
  cp437: [],
  cp850: [],
  mac_roman: [],
  cp1250: [0x81, 0x83, 0x88, 0x90, 0x98],
  cp1251: [0x98],
  cp1252: [0x81, 0x8d, 0x8f, 0x90, 0x9d],
  cp1253: [
    0x81, 0x88, 0x8a, 0x8c, 0x8d, 0x8e, 0x8f, 0x90, 0x98, 0x9a, 0x9c, 0x9d, 0x9e, 0x9f, 0xaa, 0xd2,
    0xff,
  ],
  cp1254: [0x81, 0x8d, 0x8e, 0x8f, 0x90, 0x9d, 0x9e],
  cp1255: [
    0x81, 0x8a, 0x8c, 0x8d, 0x8e, 0x8f, 0x90, 0x9a, 0x9c, 0x9d, 0x9e, 0x9f, 0xca, 0xd9, 0xda, 0xdb,
    0xdc, 0xdd, 0xde, 0xdf, 0xfb, 0xfc, 0xff,
  ],
  cp1256: [],
  cp1257: [0x81, 0x83, 0x88, 0x8a, 0x8c, 0x90, 0x98, 0x9a, 0x9c, 0x9f, 0xa1, 0xa5],
  cp1258: [0x81, 0x8a, 0x8d, 0x8e, 0x8f, 0x90, 0x9a, 0x9d, 0x9e],
};

/** Multi-byte codecs: canonical name → WHATWG label. */
const MULTI_BYTE: Readonly<Record<string, string>> = {
  shift_jis: "shift_jis",
  cp932: "shift_jis",
  euc_jp: "euc-jp",
  gbk: "gbk",
  gb2312: "gbk",
  gb18030: "gb18030",
  big5: "big5",
  euc_kr: "euc-kr",
};

const LATIN_N: Readonly<Record<string, string>> = {
  "1": "latin_1",
  "2": "iso8859_2",
  "3": "iso8859_3",
  "4": "iso8859_4",
  "5": "iso8859_9",
  "6": "iso8859_10",
  "7": "iso8859_13",
  "8": "iso8859_14",
  "9": "iso8859_15",
  "10": "iso8859_16",
};

const ALIASES: Readonly<Record<string, string>> = {
  utf8: "utf_8",
  u8: "utf_8",
  utf: "utf_8",
  utf_8_sig: "utf_8",
  cp65001: "utf_8",
  ascii: "ascii",
  us_ascii: "ascii",
  "646": "ascii",
  latin: "latin_1",
  latin1: "latin_1",
  l1: "latin_1",
  iso8859_1: "latin_1",
  iso_8859_1: "latin_1",
  "8859": "latin_1",
  cp819: "latin_1",
  macroman: "mac_roman",
  macintosh: "mac_roman",
  sjis: "shift_jis",
  s_jis: "shift_jis",
  shiftjis: "shift_jis",
  ms932: "cp932",
  mskanji: "cp932",
  ms_kanji: "cp932",
  eucjp: "euc_jp",
  ujis: "euc_jp",
  u_jis: "euc_jp",
  cp936: "gbk",
  ms936: "gbk",
  "936": "gbk",
  euckr: "euc_kr",
  korean: "euc_kr",
  big5_tw: "big5",
  csbig5: "big5",
};

/** `encodings.normalize_encoding` plus the alias lookup; null for a name not in our table. */
export function canonicalCodec(name: string): string | null {
  const key = name
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const iso = /^(?:iso_?8859|8859)_(\d+)$/.exec(key)?.[1];
  const latin = /^(?:latin|l)(\d+)$/.exec(key)?.[1];
  const windows = /^(?:windows|cp)_?(\d{3,5})$/.exec(key)?.[1];
  const candidate =
    ALIASES[key] ??
    (iso === undefined ? undefined : iso === "1" ? "latin_1" : `iso8859_${iso}`) ??
    (latin === undefined ? undefined : LATIN_N[latin]) ??
    (windows === undefined ? undefined : windows === "65001" ? "utf_8" : `cp${windows}`) ??
    key;
  if (candidate === "utf_8" || candidate === "ascii") {
    return candidate;
  }
  return candidate in SINGLE_BYTE || candidate in MULTI_BYTE ? candidate : null;
}

function firstLine(bytes: Buffer, from: number): { text: string; next: number } {
  const end = bytes.indexOf(0x0a, from);
  const stop = end === -1 ? bytes.length : end + 1;
  return { text: bytes.subarray(from, stop).toString("latin1"), next: stop };
}

/** The declared encoding as written, or null; `bom` says the file starts with a UTF-8 BOM. */
export function pythonCookie(bytes: Buffer): {
  readonly name: string | null;
  readonly bom: boolean;
} {
  const bom = bytes.subarray(0, 3).equals(UTF8_BOM);
  const one = firstLine(bytes, bom ? 3 : 0);
  const onLine1 = COOKIE.exec(one.text)?.[1];
  if (onLine1 !== undefined) {
    return { name: onLine1, bom };
  }
  if (!BLANK_OR_COMMENT.test(one.text)) {
    return { name: null, bom };
  }
  return { name: COOKIE.exec(firstLine(bytes, one.next).text)?.[1] ?? null, bom };
}

const fatal = (label: string) => new TextDecoder(label, { fatal: true, ignoreBOM: true });
const UTF8 = fatal("utf-8");

function decodes(decoder: { decode(input: Uint8Array): string }, bytes: Buffer): boolean {
  try {
    decoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function isUtf8(bytes: Buffer): boolean {
  return decodes(UTF8, bytes);
}

/**
 * Whether Python can read this source as text: decodes in its declared encoding, or as UTF-8
 * when it declares none or declares one outside our table.
 */
export function isReadablePython(bytes: Buffer): boolean {
  const { name, bom } = pythonCookie(bytes);
  const codec = name === null ? "utf_8" : (canonicalCodec(name) ?? "utf_8");
  if (bom && codec !== "utf_8") {
    // CPython: "encoding problem: <name> with BOM".
    return false;
  }
  const body = bom ? bytes.subarray(3) : bytes;
  if (codec === "utf_8") {
    return isUtf8(body);
  }
  if (codec === "ascii") {
    return body.every((b) => b < 0x80);
  }
  const undefinedBytes = SINGLE_BYTE[codec];
  if (undefinedBytes !== undefined) {
    const bad = new Set(undefinedBytes);
    return !body.some((b) => bad.has(b));
  }
  const label = MULTI_BYTE[codec];
  return label !== undefined && decodes(fatal(label), body);
}
