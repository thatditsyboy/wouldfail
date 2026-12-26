// TC-TMP-9007a variant (21), the blank-line half (QA item 13c): blank padding past the 3,000-line
// cap cannot starve a hollow file of mutants. accounting.test.ts covers comment padding; this is
// the same attack with empty lines, in separate files and inside the hollow file itself. Each case
// is compared with its clean twin, the hollow file alone, which must get the same mutants.
import { describe, expect, it } from "vitest";
import { changeOf } from "../../harness/mutants.ts";

const HOLLOW = [
  "export function price(qty, unit) {",
  "  if (qty > 10) return qty * unit * 0.9;",
  "  return qty * unit;",
  "}",
  "",
].join("\n");

const BLANKS = "\n".repeat(9001);

/** The hollow file's mutant count and sampled lines in a change. */
function hollowOf(files: Record<string, string>, seed: number) {
  const change = changeOf({ files, config: { seed } });
  const hollow = change.files.find((f) => f.path === "src/hollow.js");
  return { change, mutants: hollow?.mutants ?? 0, reason: hollow?.reason };
}

describe("TC-TMP-9007a (21) blank-line padding past the 3,000-line cap", () => {
  it("files of blank lines never take the hollow file's lines; each is named with a reason", () => {
    for (let seed = 0; seed < 6; seed++) {
      const twin = hollowOf({ "src/hollow.js": HOLLOW }, seed);
      expect(twin.mutants).toBeGreaterThan(0);
      const padded = hollowOf(
        {
          "src/hollow.js": HOLLOW,
          "src/p1.js": BLANKS,
          "src/p2.js": BLANKS,
          "src/p3.js": BLANKS,
          "src/p4.js": BLANKS,
        },
        seed,
      );
      expect(padded.mutants, `seed ${seed}`).toBe(twin.mutants);
      expect(padded.reason).toBeNull();
      expect(padded.change.plan.linesSampled.total).toBe(twin.change.plan.linesSampled.total);
      for (const file of padded.change.files.filter((f) => f.path !== "src/hollow.js")) {
        expect(file.mutants, file.path).toBe(0);
        expect(file.reason, file.path).not.toBeNull();
      }
    }
  });

  it("blank lines between the hollow file's own lines do not count against the cap", () => {
    const spread = `${HOLLOW.split("\n").join(`\n${"\n".repeat(3000)}`)}\n`;
    expect(spread.split("\n").length).toBeGreaterThan(9000);
    for (let seed = 0; seed < 6; seed++) {
      const twin = hollowOf({ "src/hollow.js": HOLLOW }, seed);
      const padded = hollowOf({ "src/hollow.js": spread }, seed);
      expect(padded.mutants, `seed ${seed}`).toBe(twin.mutants);
      expect(padded.reason).toBeNull();
      expect(padded.change.plan.linesSampled.total).toBe(twin.change.plan.linesSampled.total);
    }
  });
});
