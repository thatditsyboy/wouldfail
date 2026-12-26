// PEP 263 cases recorded from CPython's tokenizer (P4-W5); shared by the scope unit tests.

export const b = (...parts: Array<string | number[]>) =>
  Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))),
  );

/** [name, bytes, readable]: what CPython's tokenizer decides for the file's text. */
export const CASES: ReadonlyArray<readonly [string, Buffer, boolean]> = [
  ["plain UTF-8", Buffer.from('x = "é"\n', "utf8"), true],
  ["Latin-1 bytes, no cookie", b('x = "', [0xe9], '"\n'), false],
  ["Latin-1 cookie on line 1", b('# -*- coding: latin-1 -*-\nx = "', [0xe9], '"\n'), true],
  [
    "Latin-1 cookie on line 2 after a shebang",
    b('#!/usr/bin/env python\n# vim: set fileencoding=latin-1 :\nx = "', [0xe9], '"\n'),
    true,
  ],
  [
    "cookie on line 2 after code is ignored",
    b('x = 1\n# coding: latin-1\ny = "', [0xe9], '"\n'),
    false,
  ],
  [
    "cookie on line 3 is ignored",
    b('#!/usr/bin/env python\n\n# coding: latin-1\ny = "', [0xe9], '"\n'),
    false,
  ],
  ["ISO-8859-15 cookie", b('# coding=iso-8859-15\nx = "', [0xa4], '"\n'), true],
  ["cp1252 with a defined byte", b('# coding: cp1252\nx = "', [0x80], '"\n'), true],
  ["cp1252 with an undefined byte", b('# coding: cp1252\nx = "', [0x81], '"\n'), false],
  ["windows-1252 alias", b('# coding: windows-1252\nx = "', [0xe9], '"\n'), true],
  ["iso-8859-3 with an undefined byte", b('# coding: iso-8859-3\nx = "', [0xa5], '"\n'), false],
  ["ascii cookie with a high byte", b('# coding: ascii\nx = "', [0xe9], '"\n'), false],
  ["ascii cookie, ASCII text", b("# coding: ascii\nx = 1\n"), true],
  ["UTF-8 BOM, no cookie", b([0xef, 0xbb, 0xbf], "x = 1\n"), true],
  ["UTF-8 BOM with a utf-8 cookie", b([0xef, 0xbb, 0xbf], "# coding: utf-8\nx = 1\n"), true],
  ["UTF-8 BOM with a latin-1 cookie", b([0xef, 0xbb, 0xbf], "# coding: latin-1\nx = 1\n"), false],
  ["utf-8 cookie, invalid UTF-8", b('# coding: utf-8\nx = "', [0xe9], '"\n'), false],
  [
    "shift_jis cookie, valid text",
    Buffer.concat([
      Buffer.from('# coding: shift_jis\nx = "'),
      Buffer.from([0x82, 0xa0]),
      Buffer.from('"\n'),
    ]),
    true,
  ],
  ["euc-jp cookie, a truncated sequence", b('# coding: euc-jp\nx = "', [0xa4], '"\n'), false],
  ["latin9 alias", b('# coding: latin9\nx = "', [0xa4], '"\n'), true],
  // CPython has no `latin_9` alias, so this is a LookupError there; the UTF-8 rule here agrees.
  ["latin-9 is not a codec name", b('# coding: latin-9\nx = "', [0xa4], '"\n'), false],
];
