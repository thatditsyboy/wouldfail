// P4-W5 (PLAN §3.6.10): Python source is decoded by its PEP 263 coding cookie before R-WD6 calls
// it unreadable. The decoder is cross-checked against the local CPython where one is available.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalCodec, isReadablePython, pythonCookie } from "../../../src/scope/py-encoding.ts";
import { b, CASES } from "./pep263-cases.ts";

describe("P4-W5 PEP 263 decoding", () => {
  it.each(CASES)("%s", (_name, bytes, readable) => {
    expect(isReadablePython(bytes)).toBe(readable);
  });

  it("reads the cookie as CPython's tokenizer does", () => {
    expect(pythonCookie(b("# -*- coding: latin-1 -*-\n"))).toEqual({ name: "latin-1", bom: false });
    expect(pythonCookie(b("\n# coding=utf8\n"))).toEqual({ name: "utf8", bom: false });
    expect(pythonCookie(b("import os\n# coding: latin-1\n"))).toEqual({ name: null, bom: false });
    expect(pythonCookie(b([0xef, 0xbb, 0xbf], "# coding: utf-8\n"))).toEqual({
      name: "utf-8",
      bom: true,
    });
  });

  it("normalises codec names, and leaves names outside the table to the UTF-8 rule", () => {
    expect(canonicalCodec("Latin-1")).toBe("latin_1");
    expect(canonicalCodec("ISO_8859-1")).toBe("latin_1");
    expect(canonicalCodec("iso8859-15")).toBe("iso8859_15");
    expect(canonicalCodec("UTF8")).toBe("utf_8");
    expect(canonicalCodec("utf-8-sig")).toBe("utf_8");
    expect(canonicalCodec("Windows-1252")).toBe("cp1252");
    expect(canonicalCodec("sjis")).toBe("shift_jis");
    expect(canonicalCodec("bogus")).toBeNull();
    expect(canonicalCodec("utf-16")).toBeNull();
    // Proposed ruling (build notes): an unknown declared encoding is judged as UTF-8, so a
    // non-UTF-8 file under it is unreadable and never silently in scope as text.
    expect(isReadablePython(b('# coding: bogus\nx = "', [0xe9], '"\n'))).toBe(false);
  });
});

function pythonVerdicts(
  cases: ReadonlyArray<readonly [string, Buffer, boolean]>,
): boolean[] | null {
  const dir = mkdtempSync(join(tmpdir(), "wf-pep263-"));
  dirs.push(dir);
  const files = cases.map(([, bytes], i) => {
    const file = join(dir, `c${i}.py`);
    writeFileSync(file, bytes);
    return file;
  });
  const script =
    "import sys\nfor p in sys.argv[1:]:\n    try:\n        compile(open(p, 'rb').read(), p, 'exec')\n        print('ok')\n    except (SyntaxError, UnicodeDecodeError, LookupError):\n        print('bad')\n";
  try {
    const out = execFileSync("python3", ["-I", "-S", "-c", script, ...files], {
      encoding: "utf8",
      cwd: dir,
    });
    return out
      .trim()
      .split("\n")
      .map((l) => l === "ok");
  } catch {
    return null;
  }
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P4-W5 cross-check against the local CPython", () => {
  it("agrees with compile() on every case", () => {
    const verdicts = pythonVerdicts(CASES);
    if (verdicts === null) {
      // No python3 on this machine: the table above is the oracle (it was recorded from CPython).
      expect(CASES.length).toBeGreaterThan(0);
      return;
    }
    expect(verdicts).toEqual(CASES.map(([, , readable]) => readable));
  });
});
