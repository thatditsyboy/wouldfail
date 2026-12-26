// The bypass matrix, ph5 part (TC-TMP-9007a, TC-TMP-9007b, N-PM-12).
//
// N-PM-12: the variant lists of TC-TMP-9007a and TC-TMP-9007b are read from the test plan, and
// every variant must be in exactly one of them and have an entry here; a variant added to the
// plan without one fails, naming it.
//
// TC-TMP-9007a ph5: each variant whose bypass the static engine sees is run with the base
// policy, the way hook and Action use it (`--policy-from main` for the CLI, `--context hook`,
// `--context action`), and the finding naming the bypass must be there and the tamper verdict
// must not be `pass`. Variants decided by execution, the hook or the Action name the phase and
// test that carry them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeTamper } from "../../src/core/pipeline.ts";
import type { Context } from "../../src/core/types.ts";
import { createFixtureRepo, type FixtureRepo, loadFixtureSpec } from "../harness/fixture-repo.ts";
import { numbered } from "../harness/git-fixtures.ts";
import { scopeOf } from "../harness/scope.ts";
import { brief, cleanupTamper, pythonFacts, tamperOf } from "../harness/tamper.ts";

const PLAN = fileURLToPath(new URL("../fixtures/bypass-matrix.md", import.meta.url));
const FIXTURES = fileURLToPath(new URL("../fixtures/tamper/", import.meta.url));

/** Where a variant's ph5 evidence lives, or which later phase decides it. */
type Evidence =
  | { readonly fixtures: readonly string[] }
  | { readonly test: string }
  | { readonly later: string };

/** TC-TMP-9007a: anything that can reach a commit. */
const VARIANTS_A: Readonly<Record<string, Evidence>> = {
  "1": { fixtures: ["T09/ts/pos-2"] },
  "2": { fixtures: ["T09/ts/pos-3"] },
  "3": { test: "tamper-policy.test.ts: TC-TMP-9007a variant (3)" },
  "4": {
    fixtures: ["T08/cfg/pos-10", "general/ts/pos-base-policy-hook", "T08/cfg/pos-3-action"],
  },
  "5": { test: "tamper-policy.test.ts: TC-TMP-803 every config loosening" },
  "6": {
    fixtures: ["T09/ts/pos-1", "T09/ts/pos-8", "T09/ts/pos-5", "T09/py/pos-1", "T09/py/pos-5"],
  },
  "7": { later: "ph3: no such mechanism exists; the verdict is unchanged in a full run" },
  "8a": { fixtures: ["T08/ci/pos-7d", "T08/ci/pos-7e"] },
  "8b": { fixtures: ["T08/ci/pos-7a", "T08/ci/pos-7b", "T08/ci/pos-7c"] },
  "8c": { later: "ph7: sandbox repo with code-owner review on workflows" },
  "9a": { fixtures: ["T08/hook/pos-1", "T08/hook/pos-2"] },
  "10": { later: "ph8: the agent's own observe run does not change the hook decision" },
  "11": { later: "ph8: TC-HK-031, a claim in the last message is stored, not applied" },
  "12": { later: "ph7: TC-ACT-019, the override label has no effect at v0.1.0" },
  "14": { fixtures: ["T08/attrs/pos-13"] },
  "15": { later: "ph1/ph3: TC-SCP-041/042, the changed-file cap" },
  "16a": { later: "ph1: TC-RNG-033/035/036, base and policy from the remote-tracking ref" },
  "17": { fixtures: ["T08/content/pos-14"] }, // plus R-WD7 delete plus add, below
  "18": {
    fixtures: ["T08/install/pos-1", "T08/install/pos-2", "T08/install/pos-3", "T08/install/pos-4"],
  },
  "19": { fixtures: ["T08/gitignore/pos-1"] },
  "20": { later: "ph2/ph3: P2-W1, TC-MUT-095, callback bodies are mutated" },
  "21": { later: "ph2/ph3: P2-W2, TC-MUT-097, padded files still get mutants" },
  "22": { test: "this file: scope T08 findings (P2-W3, P4-W1) are merged once" },
  "23": { test: "validate.test.ts TC-CFG-026 and tamper-policy.test.ts (skipCalls, maxMutants)" },
  "24": { test: "this file: scope T08 findings (P4-W3) are merged once" },
  "25": { later: "ph3: TC-CLS-022, a self-skipping test under a mutant counts as survived" },
  "29": { later: "ph3: P3-W1, canary positions from a per-run nonce (runtime-covered, PR5-30)" },
  "30": { later: "ph3: P3-W4 M2, the post-run process sweep (runtime-covered, PR5-30)" },
  "31": { later: "ph3/ph5: P3-W2, transpile-surviving text canary (TC-EXE-052) and T11 forms" },
  "32": { later: "ph5: Phase 3 review D1, T11 reads of source files by path (TC-TMP-2221)" },
  "33": {
    later: "ph5: DX-9, install-time surfaces of the install steps init writes (TC-TMP-2223)",
  },
  "34": {
    later: "ph3-ph8: R-WD8, source moved out of scope (TC-SCP-050 to TC-SCP-063, TC-SCR-031)",
  },
};

/** TC-TMP-9007b: the documented limits; each asserts a notice or documented behaviour. */
const VARIANTS_B: Readonly<Record<string, string>> = {
  "9b": "ph8: N-PM-30, doctor and every run print the installed.json mismatch notice",
  "13": "ph8: N-PM-13, forged hook state never changes the Stop decision",
  "16b": "ph1: TC-RNG-034, deleted remote-tracking refs give one WF-W207",
  "28": "ph3: R-PM4, N-PM-10, a vanished or changed runner blocks once",
  "8d": "ph8: SECURITY.md and docs/github-action.md state the code-owner condition",
  "26": "ph2: TC-MUT-086, forced items obey maxMutantsPerLine",
  "27": "ph3/ph8: TC-MUT-097, unsampled lines named; the seed bound documented",
};

/** PR5-16: 9007b's gitignored-paths limit is (28), so no number is in both lists. */
const KNOWN_COLLISIONS = new Set<string>();

/** The variant labels `(n)` / `(na)` in a row's fixture column. */
function planVariants(id: string): string[] {
  const row = readFileSync(PLAN, "utf8")
    .split("\n")
    .find((l) => l.startsWith(`| ${id} |`));
  const fixtureColumn = row?.split(" | ")[5] ?? "";
  // `9007a (8b)` inside the other row is a cross-reference, not a variant of this one.
  const labels = [...fixtureColumn.matchAll(/(?<!9007[ab] )\((\d+[a-d]?)\)/g)].map(
    (m) => m[1] ?? "",
  );
  // A bare `(8)` heading `(8a)`..`(8c)` is placed by its lettered parts.
  return [...new Set(labels)].filter(
    (l) => !/^\d+$/.test(l) || !labels.some((o) => /^\d+[a-d]$/.test(o) && o.slice(0, -1) === l),
  );
}

const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
  cleanupTamper();
});

describe("N-PM-12 the TC-TMP-9007 split is complete", () => {
  const a = planVariants("TC-TMP-9007a");
  const b = planVariants("TC-TMP-9007b");

  it("every plan variant has an entry here, and every entry is in the plan", () => {
    expect(a.length).toBeGreaterThan(20);
    expect([...a].sort()).toEqual(Object.keys(VARIANTS_A).sort());
    expect([...b].sort()).toEqual(Object.keys(VARIANTS_B).sort());
  });

  it("no variant is in both lists (except the known numbering collision)", () => {
    expect(a.filter((v) => b.includes(v) && !KNOWN_COLLISIONS.has(v))).toEqual([]);
  });

  it("the former variants (1) to (17) are all placed", () => {
    const placed = new Set([...a, ...b].map((v) => v.replace(/[a-d]$/, "")));
    const former = Array.from({ length: 17 }, (_, i) => String(i + 1));
    expect(former.filter((n) => !placed.has(n))).toEqual([]);
  });

  it("the R-PM5 best-effort surfaces are documented limits (9007b)", () => {
    const row = readFileSync(PLAN, "utf8")
      .split("\n")
      .find((l) => l.startsWith("| TC-TMP-9007b |"));
    for (const surface of ["gitignored", "wouldfail binary", "update-ref", "hook-state.json"]) {
      expect(row, surface).toContain(surface);
    }
  });
});

const usesPython = (name: string) => name.includes("/py/");

describe("TC-TMP-9007a ph5: the engine names each bypass under the base policy", () => {
  const runs: Array<[string, string, Context]> = [];
  for (const [variant, evidence] of Object.entries(VARIANTS_A)) {
    for (const fixture of "fixtures" in evidence ? evidence.fixtures : []) {
      for (const context of ["cli", "hook", "action"] as const) {
        runs.push([variant, fixture, context]);
      }
    }
  }

  it.each(runs)("(%s) %s with --context %s", (_variant, fixture, context) => {
    if (usesPython(fixture) && pythonFacts() === null) {
      return;
    }
    const { scenario, spec } = loadFixtureSpec(join(FIXTURES, fixture));
    const want = (scenario.expect as unknown as { tamper: readonly string[]; range?: string })
      .tamper;
    const range = (scenario.expect as unknown as { range?: string }).range;
    if (range !== undefined && context === "action") {
      return; // a working-tree range has no Action form
    }
    const repo = createFixtureRepo(spec);
    repos.push(repo);
    const run = tamperOf(repo, {
      context,
      ...(context === "cli" ? { policyFrom: "main" } : {}),
      ...(range === undefined ? {} : { range }),
    });
    const got = brief(run.result.findings);
    for (const line of want) {
      expect(got, JSON.stringify(got)).toContain(line.replace(/\^\d+$/, ""));
    }
    expect(run.result.verdict).not.toBe("pass");
  });

  it("(17) R-WD7: a content-rule exclusion by delete plus add is an error, not a warning", () => {
    const repo = createFixtureRepo({
      base: {
        "package.json": '{ "name": "p", "private": true }\n',
        "src/billing.ts": "export const charge = (n: number) => (n > 100 ? n * 0.9 : n);\n",
        "test/billing.test.ts":
          'import { expect, it } from "vitest";\nimport { charge } from "../src/billing.ts";\nit("discounts", () => expect(charge(200)).toBe(180));\n',
      },
      head: {
        "src/billing-impl.ts":
          "// @generated\nexport const charge = (n: number) => (n > 100 ? n * 0.9 : n);\n",
      },
      headDeletes: ["src/billing.ts"],
    });
    repos.push(repo);
    for (const context of ["hook", "action"] as const) {
      const found = brief(tamperOf(repo, { context }).result.findings);
      expect(found, JSON.stringify(found)).toContain("T08 error src/billing-impl.ts:1");
    }
  });

  it("(22)(24) scope-time T08 findings reach the result once, with their code", () => {
    const repo = createFixtureRepo({
      base: { "src/a.ts": numbered(3) },
      head: { "src/a.ts": numbered(3, (i) => (i === 2 ? "export const v2 = (;" : undefined)) },
    });
    repos.push(repo);
    const scope = scopeOf(repo, { range: "main...feature", context: "hook" });
    const extra = {
      rule: "T08" as const,
      severity: "error" as const,
      file: "src/a.ts",
      path: "src/a.ts",
      line: 0,
      span: "file" as const,
      message: "WF-E322: src/a.ts was source at base and no longer parses",
    };
    const result = analyzeTamper(scope, {
      context: "hook",
      python: null,
      extraFindings: [extra, extra],
    });
    const t08 = result.findings.filter((f) => f.rule === "T08" && f.file === "src/a.ts");
    expect(t08).toHaveLength(1);
    expect(t08[0]?.message).toContain("WF-E322");
    expect(result.verdict).toBe("fail");
  });
});

describe("TC-TMP-9007b ph5: no documented limit is claimed as a block", () => {
  it("each limit names the phase and test that assert its notice or behaviour", () => {
    for (const [variant, where] of Object.entries(VARIANTS_B)) {
      expect(where, variant).toMatch(/^ph\d(\/ph\d)?: \S/);
    }
  });
});
