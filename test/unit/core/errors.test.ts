import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { allFlags } from "../../../src/cli/flags.ts";
import { FLAG_KEYS, KEYS } from "../../../src/config/schema.ts";
import {
  type CatalogueCode,
  ERROR_CATALOGUE,
  type ErrorCode,
  formatDiagnostic,
  formatError,
  isUnprintable,
  oneLine,
  toWouldfailError,
  WouldfailError,
} from "../../../src/core/errors.ts";
import { FR103 } from "../../harness/diagnostics.ts";

const codes = Object.keys(ERROR_CATALOGUE) as CatalogueCode[];
const errorCodes = codes.filter((c): c is ErrorCode => c.startsWith("WF-E"));

/** PLAN §4.2, transcribed: code → [exit, class]. */
const PLAN_4_2: Readonly<Record<string, readonly [number | null, string]>> = {
  "WF-E201": [2, "usage"],
  "WF-E202": [2, "usage"],
  "WF-E203": [2, "usage"],
  "WF-E204": [2, "usage"],
  "WF-E205": [2, "usage"],
  "WF-E206": [2, "usage"],
  "WF-E207": [2, "usage"],
  "WF-E208": [2, "usage"],
  "WF-E209": [2, "usage"],
  "WF-E210": [2, "usage"],
  "WF-E301": [3, "environment"],
  "WF-E302": [3, "environment"],
  "WF-E303": [3, "environment"],
  "WF-E304": [3, "environment"],
  "WF-E305": [3, "environment"],
  "WF-E306": [3, "repo"],
  "WF-E307": [3, "repo"],
  "WF-E308": [3, "environment"],
  "WF-E309": [3, "repo"],
  "WF-E310": [3, "environment"],
  "WF-E311": [3, "environment"],
  "WF-E312": [3, "repo"],
  "WF-E314": [3, "repo"],
  "WF-E315": [3, "environment"],
  "WF-E316": [3, "environment"],
  "WF-E317": [3, "repo"],
  "WF-E318": [3, "repo"],
  "WF-E319": [3, "repo"],
  "WF-E320": [3, "repo"],
  "WF-E321": [3, "repo"],
  // PLAN §3.6.10 P4-W1. The catalogue class is `repo`; a failure the base already had is
  // reported with class `internal` (src/lang/py/analysis.ts).
  "WF-E322": [3, "repo"],
  "WF-E323": [3, "repo"],
  "WF-E324": [3, "environment"],
  // P7-15 (owner ruling 2026-12-18): exit 3 in the CLI table; the Action step exits 128 + n.
  "WF-E325": [3, "environment"],
  // Coordinator ruling 2026-12-22: Python tamper inputs with no Python 3.10+ to read them.
  "WF-E326": [3, "environment"],
  "WF-E327": [3, "repo"],
  "WF-E329": [3, "repo"],
  "WF-E330": [3, "repo"],
  "WF-E331": [3, "repo"],
  // Coordinator ruling 2026-12-25: the runner crashed in the baseline before any test.
  "WF-E332": [3, "repo"],
  "WF-E333": [3, "repo"],
  "WF-E401": [4, "internal"],
  "WF-E402": [4, "internal"],
  "WF-W101": [null, "warning"],
  "WF-W102": [null, "warning"],
  "WF-W201": [null, "notice"],
  "WF-W202": [null, "notice"],
  "WF-W203": [null, "notice"],
  "WF-W204": [null, "notice"],
  "WF-W205": [null, "notice"],
  "WF-W206": [null, "notice"],
  "WF-W207": [null, "notice"],
  // R-WD8 (scope-move): source moved out of scope, and an unlinked shrink.
  "WF-W208": [null, "notice"],
  "WF-W211": [null, "notice"],
  // Owner ruling on N-PM-9 (2026-12-22); the PLAN §4.2 row lands on main.
  "WF-W209": [null, "notice"],
  // P4-D15: unknowns that cannot change the outcome.
  "WF-W210": [null, "notice"],
  // PE-24 (state-reset): the real HOME is not covered.
  "WF-W212": [null, "notice"],
  "WF-W219": [null, "warning"],
  "WF-W220": [null, "notice"],
};

/**
 * Codes PLAN names before their code lands on main, with the branch that delivers each. Remove an
 * entry when its branch merges: the test below fails while an implemented code is still listed.
 */
const PLANNED_CODES: Readonly<Record<string, string>> = {};

describe("TC-ERR-007 catalogue equals PLAN §4.2", () => {
  it("has exactly the PLAN codes, exit codes and classes", () => {
    expect([...codes].sort()).toEqual(Object.keys(PLAN_4_2).sort());
    for (const code of codes) {
      expect([ERROR_CATALOGUE[code].exitCode, ERROR_CATALOGUE[code].errorClass]).toEqual(
        PLAN_4_2[code],
      );
    }
  });

  it("uses WF-E<nnn> codes whose first digit is the exit code (R1)", () => {
    for (const code of errorCodes) {
      expect(code).toMatch(/^WF-E\d{3}$/);
      expect(Number(code.charAt(4))).toBe(ERROR_CATALOGUE[code].exitCode);
    }
  });

  it("never lists the retired WF-E313", () => {
    expect(codes).not.toContain("WF-E313");
  });

  it("matches the error table in PLAN.md itself", () => {
    const plan = readFileSync(new URL("../../../PLAN.md", import.meta.url), "utf8");
    const listed = [...plan.matchAll(/^\| (WF-[EW]\d{3}) \| (\d|\u2014) \|/gm)].map((m) => m[1]);
    // A code a §3.6 ruling creates ("new code **`WF-E3xx`**") counts until §4.2 lists it.
    const ruled = [...plan.matchAll(/new code \*\*`(WF-E\d{3})`\*\*/g)].map((m) => m[1]);
    // Ruled on main (P2-W6) and not yet on this branch's PLAN.md; drop once the branches merge.
    const ruledOnMain = ["WF-E323", "WF-E325", "WF-W209"];
    const known = new Set([...listed, ...ruled, ...ruledOnMain]);
    const implemented = [...known].filter((code) => code !== undefined && !(code in PLANNED_CODES));
    expect(implemented.sort()).toEqual([...codes].sort());
  });

  it("lists only planned codes that PLAN names and the catalogue does not have yet", () => {
    const plan = readFileSync(new URL("../../../PLAN.md", import.meta.url), "utf8");
    for (const [code, branch] of Object.entries(PLANNED_CODES)) {
      // Implemented but still listed: remove it from PLANNED_CODES now that `branch` merged.
      expect(codes as readonly string[], `${code} landed (${branch})`).not.toContain(code);
      expect(plan, `${code} is no longer in PLAN.md`).toContain(`| ${code} |`);
    }
  });
});

describe("TC-ERR-003 hint quality", () => {
  const keys = KEYS.map((k) => k.path);
  const flags = allFlags().map((f) => `--${f.name}`);
  it.each(codes)("%s has a non-empty hint naming a flag, config key or command", (code) => {
    const { hint, title } = ERROR_CATALOGUE[code];
    expect(title.length).toBeGreaterThan(5);
    expect(hint.length).toBeGreaterThan(10);
    const namesFlag = flags.some((f) => hint.includes(f));
    const namesKey = keys.some((k) => hint.includes(`\`${k}\``) || hint.includes(`"${k}"`));
    const namesCommand =
      /`(wouldfail|git|nvm)[^`]*`|wouldfail <base>|https:\/\/github\.com|`fetch-depth: 0`|wouldfail\.config\.json/.test(
        hint,
      );
    expect(namesFlag || namesKey || namesCommand).toBe(true);
  });

  it("every config-backed flag in the schema exists in the CLI", () => {
    for (const def of FLAG_KEYS) {
      expect(flags).toContain(`--${def.flag?.name}`);
    }
  });
});

describe("formatDiagnostic (TC-ERR-001 shape)", () => {
  it.each(codes)("%s renders the three-line FR-103 shape with its anchor", (code) => {
    const text = formatDiagnostic(code, "something happened", ERROR_CATALOGUE[code].hint);
    expect(text).toMatch(FR103);
    expect(text).toContain(`docs/errors.md#${code.toLowerCase()}\n`);
    expect(
      text.startsWith(
        `wouldfail: ${code.startsWith("WF-W") ? ERROR_CATALOGUE[code].errorClass : "error"} `,
      ),
    ).toBe(true);
  });

  it("keeps the what line on one line and strips control characters", () => {
    const text = formatDiagnostic(
      "WF-E201",
      "two\nlines\r\nhere \u001b[2J\u202e",
      "wouldfail --help",
    );
    expect(text.split("\n")).toHaveLength(4);
    expect(text).toMatch(FR103);
    expect([...text.replaceAll("\n", "")].some((c) => isUnprintable(c.codePointAt(0) ?? 0))).toBe(
      false,
    );
  });

  it("oneLine collapses whitespace runs", () => {
    expect(oneLine(" a\n\n b ")).toBe("a b");
  });
});

describe("WouldfailError", () => {
  it.each(errorCodes)("%s maps to its catalogue exit code and hint", (code) => {
    const error = new WouldfailError(code, "something happened");
    expect(error.exitCode).toBe(ERROR_CATALOGUE[code].exitCode);
    expect(error.hint).toBe(ERROR_CATALOGUE[code].hint);
    expect(error.errorClass).toBe(ERROR_CATALOGUE[code].errorClass);
    expect(formatError(error)).toMatch(FR103);
  });

  it("accepts a specific hint and details (02 §5.4 signature)", () => {
    const error = new WouldfailError("WF-E201", "unknown flag --x", "wouldfail --help", {
      flag: "--x",
    });
    expect(error.hint).toBe("wouldfail --help");
    expect(error.details).toEqual({ flag: "--x" });
  });

  it("wraps unknown errors as WF-E401 (Q3)", () => {
    expect(toWouldfailError(new TypeError("boom")).code).toBe("WF-E401");
    expect(toWouldfailError("text").exitCode).toBe(4);
    const known = new WouldfailError("WF-E202", "x");
    expect(toWouldfailError(known)).toBe(known);
  });
});
