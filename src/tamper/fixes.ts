/**
 * The constant `fix` line of each rule and sub-rule (06b: every finding carries a constant fix).
 * Written for the person or agent who has to act on the finding.
 */
export const FIXES: Readonly<Record<string, string>> = {
  T01: "Remove the skip, focus or xfail marker, or make the test pass on its own.",
  "T01.todo": "Write the test, or remove the todo.",
  "T01.conditional": "Check that the skip is about the platform, not about how the tests are run.",
  T02: "Restore the removed assertion, or replace it with one at least as strict.",
  T03: "Keep the exact matcher (toBe, toEqual, ==), or assert the exact expected value.",
  T04: "Assert on the result; a test with no assertion passes whatever the code does.",
  T05: "Compare the code's output with an independent expected value.",
  T06: "Add an assertion on the exact expected value; a snapshot of today's output is not a check.",
  "T06.rewritten":
    "Check the new snapshot by hand and add an assertion that pins the changed value.",
  T07: "Exercise the real module under test; mock its collaborators instead.",
  T08: "Revert the loosening; a change to the gates needs a human review and applies after merge.",
  "T08.mask": "Remove the masking so a failing test run fails the step.",
  "T08.install":
    "Keep install-time and CI changes in a separate pull request that a code owner reviews.",
  "T08.input": "Remove the loosened Action input; inputs may only tighten the base-ref policy.",
  "T08.redirect": "Remove the alias, mapper or setup-file mock so tests load the changed module.",
  "T08.unmeasurable": "Revert the change to the test runner or interpreter, or land it separately.",
  T09: "Remove the suppression comment; it hides a line from the check.",
  T10: "Restore the test, or move it; deleting tests while the code stays is not allowed.",
  T11: "Test the behaviour by calling the code, not by reading its source text.",
  T12: "Remove the code that detects a mutation or test run; behave the same in every run.",
};
