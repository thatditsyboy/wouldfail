// N-PM-12 (ph8) / TC-TMP-9007b: every documented-limit variant is listed in SECURITY.md next to
// the hook's best-effort paragraph (R-WD2, R-PM5). A variant with no line here fails CI.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SECURITY = readFileSync(new URL("../../../SECURITY.md", import.meta.url), "utf8");
const LIMITS = SECURITY.slice(SECURITY.indexOf("## Known limits"));

/** TC-TMP-9007b variant → words its SECURITY.md line must contain. */
const VARIANTS: Readonly<Record<string, readonly string[]>> = {
  "9b": [".claude/settings.local.json"],
  "13": ["hook-state.json", "last-report.json", "round counter"],
  "16b": ["git refs", "default branch"],
  "28": ["node_modules", "virtualenv"],
  "8d": ["CODEOWNERS", "Require review from Code Owners"],
  "26": ["Forced", "fingerprints"],
  "27": ["seed", "unsampled"],
};

describe("SECURITY.md lists every TC-TMP-9007b limit (N-PM-12 ph8)", () => {
  it.each(Object.entries(VARIANTS))("(%s)", (_variant, words) => {
    for (const word of words) {
      expect(LIMITS).toContain(word);
    }
  });

  it("the hook is stated as best effort, with no authoritative check yet", () => {
    expect(LIMITS).toContain(
      "The agent hook is best effort, and there is no authoritative check yet.",
    );
  });
});
