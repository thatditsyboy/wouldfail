// BT-16 check 3 on the real fx-pytest-py case (hook on agent-pr): `and country != "XX"` on
// pkg/eligibility.py line 5 is mutated because its expression (lines 3-5) contains the changed
// line 4, so it is on the diff by its anchor, as BT-15 counts it. A citation the anchor does not
// cover, or a row whose line is not its mutant's, still fails.
import { describe, expect, it } from "vitest";
import { feedbackChecks, MAX_ANCHOR_LINES } from "../../../bench/hooks/feedback.mjs";

const ROW =
  'SURVIVED m7 pkg/eligibility.py:5 can_ship | and country != "XX"  ->  or country != "XX" | ran: tests/test_eligibility.py::test_ships_a_parcel_at_the_weight_limit | untested case: exactly one of `?`, `?` truthy';
const reason = (row: string) =>
  `## wouldfail: FAIL\n\n\`\`\`text\n${row}\n\`\`\`\n\nFull report: .git/wouldfail/last-report.json`;
const changed = new Set(["pkg/eligibility.py:4"]);
// Taken from that run's last-report.json.
const M7 = { id: "m7", file: "pkg/eligibility.py", line: 5, anchor: { line: 3, endLine: 5 } };

const out = (row: string, mutants: readonly (typeof M7)[]) =>
  feedbackChecks({ reason: reason(row), stdout: "", changed, negativeControls: [], mutants })
    .outOfDiffItems;

describe("BT-16 out-of-diff check, by anchor", () => {
  it("the real pytest row is on the diff through its anchor", () => {
    expect(out(ROW, [M7])).toEqual([]);
  });

  it("without the report the check stays strict", () => {
    expect(out(ROW, [])).toEqual(["pkg/eligibility.py:5"]);
  });

  it("an anchor that does not touch a changed line still fails", () => {
    expect(out(ROW, [{ ...M7, anchor: { line: 5, endLine: 6 } }])).toEqual([
      "pkg/eligibility.py:5",
    ]);
  });

  it("a row citing a line that is not its mutant's still fails", () => {
    expect(out(ROW.replace(":5 ", ":9 "), [M7])).toEqual(["pkg/eligibility.py:9"]);
  });

  it("an anchor wider than MAX_ANCHOR_LINES never excuses a citation", () => {
    const wide = { ...M7, anchor: { line: 1, endLine: MAX_ANCHOR_LINES + 1 } };
    expect(out(ROW, [wide])).toEqual(["pkg/eligibility.py:5"]);
    const edge = { ...M7, anchor: { line: 4, endLine: 4 + MAX_ANCHOR_LINES - 1 } };
    expect(out(ROW, [edge])).toEqual([]);
  });

  it("a cited line outside its own anchor still fails", () => {
    expect(out(ROW, [{ ...M7, anchor: { line: 3, endLine: 4 } }])).toEqual([
      "pkg/eligibility.py:5",
    ]);
  });

  it("two rows on one file:line are each judged by their own mutant", () => {
    const both = `${ROW}\n${ROW.replace("m7", "m9")}`;
    const off = { ...M7, id: "m9", anchor: { line: 5, endLine: 6 } };
    expect(out(both, [M7, off])).toEqual(["pkg/eligibility.py:5"]);
    expect(out(both, [M7, { ...M7, id: "m9" }])).toEqual([]);
  });

  it("a row under another mutant's id still fails", () => {
    expect(out(ROW.replace("m7", "m8"), [M7])).toEqual(["pkg/eligibility.py:5"]);
  });
});
