// Property tests for the Q13 commit-subject check. Also the first fast-check suite in the repo,
// which OpenSSF Scorecard's Fuzzing check detects by the single-line import below (W-13).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkSubject, MAX_SUBJECT, TYPES } from "../../scripts/check-commits.mjs";

const RUNS = Number(process.env["FAST_CHECK_RUNS"] ?? 100);

const scope = fc.stringMatching(/^[a-z0-9][a-z0-9._/-]{0,10}$/);
const summary = fc
  .stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ,'()-]{0,60}[A-Za-z0-9)]$/)
  .filter((s) => !s.endsWith("."));

describe("checkSubject properties", () => {
  it("accepts every well-formed conventional subject", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TYPES),
        fc.option(scope, { nil: undefined }),
        fc.boolean(),
        summary,
        (type, sc, bang, text) => {
          const subject = `${type}${sc === undefined ? "" : `(${sc})`}${bang ? "!" : ""}: ${text}`;
          fc.pre(subject.length <= MAX_SUBJECT);
          expect(checkSubject(subject)).toEqual([]);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("rejects any subject without a known type prefix", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (text) => {
        fc.pre(!TYPES.some((type) => text.startsWith(type)));
        expect(checkSubject(text).length).toBeGreaterThan(0);
      }),
      { numRuns: RUNS },
    );
  });
});
