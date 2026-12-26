/**
 * TC-ERR-008 (R-PM4, PR-3A-8): an environment-class runner error is class `repo`, with a
 * `T08.unmeasurable` error naming the file, when the change altered a runner input. Never
 * `environment` then.
 */
import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../src/core/errors.ts";
import { failureFromError, runnerCause } from "../../../src/runners/engine-setup.ts";

const RUNNER_CODES = ["WF-E303", "WF-E304", "WF-E305"] as const;

const INPUTS = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  "packages/web/.nvmrc",
  "packages/web/pnpm-lock.yaml",
];

describe("TC-ERR-008 class by cause for runner errors", () => {
  it.each(INPUTS)(
    "a change to %s makes WF-E303/304/305 class repo with T08.unmeasurable",
    (file) => {
      const cause = runnerCause(["src/a.ts", file]);
      expect(cause).toBe(file);
      for (const code of RUNNER_CODES) {
        const failure = failureFromError(new WouldfailError(code, "the runner cannot run"), cause);
        expect(failure.errorClass).toBe("repo");
        expect(failure.finding).toMatchObject({
          rule: "T08",
          subRule: "unmeasurable",
          severity: "error",
          file,
        });
        expect(failure.finding?.message).toContain(file);
      }
    },
  );

  it("with no runner input changed, the same errors stay environment and name no file", () => {
    for (const changed of [
      [],
      ["src/a.ts", "README.md"],
      ["docs/package.json.md", "src/yarn.ts"],
    ]) {
      const cause = runnerCause(changed);
      expect(cause).toBeNull();
      for (const code of RUNNER_CODES) {
        const failure = failureFromError(new WouldfailError(code, "x"), cause);
        expect(failure.errorClass).toBe("environment");
        expect(failure.finding).toBeNull();
      }
    }
  });

  it("a repo-class code stays repo whatever changed", () => {
    expect(failureFromError(new WouldfailError("WF-E306", "red"), null).errorClass).toBe("repo");
    expect(failureFromError(new WouldfailError("WF-E306", "red"), ".nvmrc").errorClass).toBe(
      "repo",
    );
  });
});
