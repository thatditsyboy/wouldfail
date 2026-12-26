/**
 * TC-RNG-037 (R-WD2, SEC-61, FR-80): `--policy-from` outside the CLI context. The fixture is
 * `git-range-basic` with a loosened config on `feature`. In Action context the flag is refused
 * (exit 2, WF-E201 naming it) and no policy is read from the named ref; in hook context it is
 * ignored with exactly one WF-W206 naming it, the policy source is `base` and every value is the
 * default branch's; in the CLI context it reads the ref (TC-CFG-012).
 */
import { afterAll, describe, expect, it } from "vitest";
import { errorBlocks } from "../harness/diagnostics.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { numbered } from "../harness/git-fixtures.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { repoEnv, scopeOf } from "../harness/scope.ts";

const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

/** main holds the policy (also as origin/main, the hook's base); feature loosens it. */
function fixture(): FixtureRepo {
  const r = createFixtureRepo({
    base: {
      "src/a.ts": numbered(3),
      "wouldfail.config.json": '{"thresholds": {"failBelow": 70, "warnBelow": 85}}\n',
    },
    head: {
      "src/a.ts": numbered(3, (i) => (i === 2 ? "export const v2 = 0;" : undefined)),
      "wouldfail.config.json":
        '{"thresholds": {"failBelow": 0, "warnBelow": 0}, "exclude": ["**"]}\n',
    },
    setup: [
      "git update-ref refs/remotes/origin/main main",
      "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main",
    ].join("\n"),
  });
  repos.push(r);
  return r;
}

describe("TC-RNG-037 --policy-from outside the CLI context", () => {
  it("action: exit 2, WF-E201 naming --policy-from, and the named ref's policy is never read", () => {
    const r = fixture();
    const refused = runInProcess(
      ["doctor", "main...feature", "--context", "action", "--policy-from", "feature"],
      r.dir,
      repoEnv(r),
    );
    expect(refused.code).toBe(2);
    const [block] = errorBlocks(refused.stderr);
    expect(block?.code).toBe("WF-E201");
    expect(block?.what).toContain("--policy-from");
    expect(refused.stdout).not.toContain("policy:");
    expect(() =>
      scopeOf(r, { context: "action", range: "main...feature", policyFrom: "feature" }),
    ).toThrow(/--policy-from/);
  });

  it("hook: one WF-W206 naming --policy-from, policy source base, every value the default branch's", () => {
    const r = fixture();
    const run = scopeOf(r, { context: "hook", policyFrom: "feature", verbosity: "normal" });
    const notices = run.log.split("\n").filter((l) => /WF-W206/.test(l));
    expect(notices.filter((l) => l.includes("--policy-from"))).toHaveLength(1);
    expect(run.config.policySource).toBe("base");
    expect(run.config.values.get("thresholds.failBelow")).toBe(0.7);
    expect(run.config.values.get("thresholds.warnBelow")).toBe(0.85);
    expect(run.config.values.get("exclude")).toEqual([]);
    const doctor = runInProcess(
      ["doctor", "--context", "hook", "--policy-from", "feature"],
      r.dir,
      repoEnv(r),
    );
    expect(doctor.stderr.match(/WF-W206: --policy-from/g)).toHaveLength(1);
    expect(doctor.stdout).toMatch(/^policy: {2}base\b/m);
  });

  it("cli (control): --policy-from feature reads feature's policy", () => {
    const r = fixture();
    const run = scopeOf(r, { range: "main...feature", policyFrom: "feature" });
    expect(run.config.values.get("thresholds.failBelow")).toBe(0);
  });
});
