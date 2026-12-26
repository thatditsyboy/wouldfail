// Error causes: OQ-01 precedence, class by cause (R-PM4, TC-ERR-008), P2-W8 `internal`, the
// codes decided from outcomes (WF-E307, WF-E309, WF-E321 per R-PM1 / OQ-12), the WF-E318 fix
// line per context (Phase 1 review n1), and the exit-code truth table (TC-SCR-019).
import { describe, expect, it } from "vitest";
import { decideGate } from "../../../src/action/gate.ts";
import { ERROR_CATALOGUE, type ErrorCode } from "../../../src/core/errors.ts";
import type { Context, ScopeResult } from "../../../src/core/types.ts";
import { outcomeFromReport } from "../../../src/hook/outcome.ts";
import { buildReport } from "../../../src/report/index.ts";
import { canaryTimeoutMessage } from "../../../src/runners/canary-placement.ts";
import {
  analysisCauses,
  capHint,
  executionCauses,
  type Outcome,
  orderCauses,
  overallClass,
  scopeCauses,
  scopeStops,
} from "../../../src/score/causes.ts";
import { exitCode, gateExit, hookBlocks } from "../../../src/score/exit.ts";
import { measured } from "../../harness/report.ts";

const scopeOfFiles = (_files: [], extra: Partial<ScopeResult> = {}): ScopeResult => ({
  files: [],
  skipped: [],
  deleted: [],
  findings: [],
  capExceeded: null,
  unmeasurable: [],
  ...extra,
});
const cause = (code: ErrorCode, extra = {}) => ({ code, message: `${code} happened`, ...extra });

describe("OQ-01 precedence", () => {
  it("scope codes first (E319, E320, E318), then catalogue order; every cause listed once", () => {
    const ordered = orderCauses([
      cause("WF-E321"),
      cause("WF-E306"),
      cause("WF-E318"),
      cause("WF-E401"),
      cause("WF-E320"),
      cause("WF-E319"),
      cause("WF-E303"),
      cause("WF-E319"),
    ]);
    expect(ordered.map((c) => c.code)).toEqual([
      "WF-E319",
      "WF-E320",
      "WF-E318",
      "WF-E303",
      "WF-E306",
      "WF-E321",
      "WF-E401",
    ]);
    expect(ordered[0]?.message).toBe("WF-E319 happened (and 1 more)");
  });

  it("TC-SCP-046 (D): WF-E318 and WF-E319 together lead with WF-E319", () => {
    const scope = scopeOfFiles([], {
      capExceeded: { sourceFiles: 201, limit: 200 },
      unmeasurable: [{ path: "src/a.ts", code: "WF-E319" }],
    });
    expect(orderCauses(scopeCauses(scope, "cli")).map((c) => c.code)).toEqual([
      "WF-E319",
      "WF-E318",
    ]);
    expect(scopeStops(scope)).toBe(true);
    expect(scopeStops(scopeOfFiles([]))).toBe(false);
  });
});

describe("TC-ERR-008 class per code, and class by cause (R-PM4)", () => {
  const repo = [
    306, 307, 309, 312, 314, 317, 318, 319, 320, 321, 322, 323, 327, 329, 330, 331, 332, 333,
  ];

  it("the catalogue default class of every WF-E3xx", () => {
    for (const code of Object.keys(ERROR_CATALOGUE).filter((c) => c.startsWith("WF-E3"))) {
      const [only] = orderCauses([cause(code as ErrorCode)]);
      const expected = repo.includes(Number(code.slice(4))) ? "repo" : "environment";
      expect(only?.errorClass, code).toBe(expected);
    }
  });

  it("an environment-default error becomes repo when the change altered its input", () => {
    const [plain] = orderCauses([cause("WF-E303")]);
    const [changed] = orderCauses([
      cause("WF-E303", { changedInput: { path: "package.json", what: "removed vitest" } }),
    ]);
    expect(plain?.errorClass).toBe("environment");
    expect(changed?.errorClass).toBe("repo");
    expect(changed?.changedInput).toEqual({ path: "package.json", what: "removed vitest" });
  });

  it("P2-W8: WF-E322 is repo when the change caused it, internal when the base failed too", () => {
    const causes = analysisCauses([
      { path: "src/b.py", message: "too-complex", errorClass: "internal", finding: null },
      { path: "src/a.ts", message: "parse error: x", errorClass: "repo", finding: null },
    ]);
    expect(causes.map((c) => c.message)).toEqual([
      "src/a.ts could not be analysed: parse error: x",
      "src/b.py could not be analysed: too-complex",
    ]);
    expect(causes[0]?.hint).toContain("doctor --mutants");
    const [internalOnly] = orderCauses(
      analysisCauses([{ path: "src/b.py", message: "x", errorClass: "internal", finding: null }]),
    );
    expect(internalOnly?.errorClass).toBe("internal");
    // the worst class of a merged code wins: one repo-caused file makes WF-E322 repo
    expect(orderCauses(causes)[0]?.errorClass).toBe("repo");
  });

  it("summary class: repo if any cause is repo, then internal, then environment", () => {
    expect(overallClass(orderCauses([cause("WF-E303"), cause("WF-E306")]))).toBe("repo");
    expect(overallClass(orderCauses([cause("WF-E303")]))).toBe("environment");
    expect(
      overallClass(orderCauses([cause("WF-E303"), cause("WF-E322", { errorClass: "internal" })])),
    ).toBe("internal");
  });
});

describe("codes decided from the selected mutants' outcomes", () => {
  const o = (status: Outcome["status"], statusReason: string | null = null): Outcome => ({
    status,
    statusReason,
  });
  const codes = (list: Outcome[]) => executionCauses(list).map((c) => c.code);

  it("N-PM-3 / TC-SCR-006 control: two not-loaded mutants give WF-E321, not a pass", () => {
    expect(codes([o("invalid", "not-loaded"), o("invalid", "not-loaded")])).toEqual(["WF-E321"]);
  });

  it("WF-E307: every mutant, or at least half, not run", () => {
    expect(codes([o("not-run", "budget"), o("not-run", "budget")])).toEqual(["WF-E307"]);
    expect(codes([o("not-run", "budget"), o("killed")])).toEqual(["WF-E307"]);
    expect(codes([o("not-run", "budget"), o("killed"), o("survived")])).toEqual([]);
  });

  it("WF-E309: runtime-invalid above 25% of executed and at least 3", () => {
    const three = [
      o("invalid", "not-loaded"),
      o("invalid", "crash-before-load"),
      o("invalid", "no-results"),
    ];
    expect(codes([...three, ...Array(8).fill(o("killed"))])).toEqual(["WF-E309"]);
    expect(codes([...three, ...Array(9).fill(o("killed"))])).toEqual([]);
    expect(codes([o("invalid", "not-loaded"), o("invalid", "unstable-kill"), o("killed")])).toEqual(
      [],
    );
  });

  it("generation-time invalid (syntax) is not runtime-invalid; n = 0 of them is still WF-E321", () => {
    expect(codes([o("invalid", "syntax")])).toEqual(["WF-E321"]);
    expect(codes([o("uncovered")])).toEqual([]);
    expect(codes([])).toEqual([]);
  });
});

describe("Phase 1 review n1: the WF-E318 fix line per context", () => {
  it.each(["cli", "hook", "action"] as const)("%s", (context: Context) => {
    const hint = capHint(context);
    if (context === "cli") {
      expect(hint).toContain("--include");
    } else {
      expect(hint).not.toMatch(/--include|--|range/);
    }
    const scope = scopeOfFiles([], { capExceeded: { sourceFiles: 201, limit: 200 } });
    expect(scopeCauses(scope, context)[0]).toMatchObject({
      code: "WF-E318",
      message: "201 changed source files exceed the 200-file cap; 1 would go unchecked",
      hint,
    });
  });
});

describe("TC-SCR-019 exit-code truth table", () => {
  const verdicts = ["pass", "warn", "fail"] as const;

  it("exitCode(): 3 verdicts x 2 modes x 2 failOn, and errors 2/3/4", () => {
    for (const verdict of verdicts) {
      for (const failOn of ["fail", "warn"] as const) {
        expect(exitCode(null, "observe", verdict, failOn)).toBe(0);
        const gate = verdict === "fail" || (verdict === "warn" && failOn === "warn") ? 1 : 0;
        expect(exitCode(null, "gate", verdict, failOn)).toBe(gate);
        for (const [code, digit] of [
          ["WF-E204", 2],
          ["WF-E306", 3],
          ["WF-E401", 4],
        ] as const) {
          expect(exitCode({ code }, "gate", verdict, failOn)).toBe(digit);
          expect(exitCode({ code }, "observe", verdict, failOn)).toBe(digit);
        }
      }
    }
  });

  it("P4-D18: canaries that only timed out are WF-E307, class repo: CLI exit 3, the Action gate fails, the hook blocks", () => {
    expect(ERROR_CATALOGUE["WF-E307"].errorClass).toBe("repo");
    const message = canaryTimeoutMessage(2, 5, 0);
    const built = buildReport(
      measured({ "src/a.ts": ["killed", "killed"] }, { errors: [{ code: "WF-E307", message }] }),
    );
    const s = built.report.summary;
    expect(s.verdict).toBe("error");
    expect(s.error?.class).toBe("repo");
    // CLI: an error exits with its first digit, in gate and observe mode alike.
    expect(built.exitCode).toBe(3);
    expect(exitCode({ code: "WF-E307" }, "observe", "pass", "fail")).toBe(3);
    // Action: a repo-caused error fails the gate whatever fail-on-error says.
    const gate = { verdict: s.verdict, errorClass: s.error?.class ?? null, mode: "gate" as const };
    expect(decideGate({ ...gate, failOn: "fail", failOnError: false }).fail).toBe(true);
    // Hook: a repo-caused error blocks, at either blockOn.
    for (const blockOn of ["warn", "fail"] as const) {
      const outcome = outcomeFromReport({
        blocks: (verdict, on) => hookBlocks(verdict, on) === "block",
        report: built.report,
        policy: { maxRounds: 1, blockOn, notifyPass: true },
        reason: () => "reason",
        reportSha: "a".repeat(64),
        reportPath: null,
        repo: { lastSuccess: null },
      });
      expect(outcome.kind).toBe("repo-error");
      expect(outcome.reason).toBe("reason");
    }
  });

  it("measured verdicts: gateExit is the gate exit under failOn, hookBlocks the hook's block", () => {
    for (const verdict of verdicts) {
      for (const failOn of ["fail", "warn"] as const) {
        const gate = verdict === "fail" || (verdict === "warn" && failOn === "warn") ? 1 : 0;
        expect(gateExit(failOn)(verdict)).toBe(`exit ${gate}`);
      }
      expect(hookBlocks(verdict, "warn")).toBe(verdict === "pass" ? "allow" : "block");
      expect(hookBlocks(verdict, "fail")).toBe(verdict === "fail" ? "block" : "allow");
    }
  });
});
