/**
 * The `T08.input` finding (R-PM9, OQ-22, N-PM-32, TC-TMP-807): an Action input from the PR's
 * workflow tried to loosen the base-ref policy. It is one finding per run, naming every ignored
 * input. When the same workflow file also carries a `T08.install` finding (a workflow change to a
 * job that runs tests or wouldfail, R-PM3), that finding folds into this one and is listed in its
 * evidence, so the reviewer sees one cause, not two.
 */
import type { ConfigValue } from "../config/schema.ts";
import type { LoosenedInput } from "../config/tighten.ts";
import type { ReportTamper, ReportV1 } from "../core/report-types.ts";

function shown(path: string, value: ConfigValue): string {
  if (
    typeof value === "number" &&
    path.startsWith("thresholds.") &&
    path !== "thresholds.minMutants"
  ) {
    return `${Math.round(value * 1000) / 10}%`;
  }
  return Array.isArray(value) ? value.join(",") : String(value);
}

export function inputFinding(
  loosened: readonly LoosenedInput[],
  inputFor: ReadonlyMap<string, string>,
  workflowFile: string,
  installAspect: string | null,
): ReportTamper {
  const items = loosened.map(
    (l) =>
      `${inputFor.get(l.path) ?? l.path}: ${shown(l.path, l.input)} (base policy ${shown(l.path, l.base)})`,
  );
  const install = installAspect === null ? "" : `; also T08.install: ${installAspect}`;
  return {
    rule: "T08.input",
    severity: "error",
    file: workflowFile,
    line: 0,
    span: "file",
    baseLine: null,
    message: "the workflow sets Action inputs that loosen the base-ref policy; they were ignored",
    evidence: `${items.join("; ")}${install}`.slice(0, 1000),
    fix: "change policy in wouldfail.config.json on the default branch; Action inputs may only tighten it",
  };
}

const byPosition = (a: ReportTamper, b: ReportTamper): number =>
  a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.rule < b.rule ? -1 : 1);

/**
 * The report with the `T08.input` finding merged in: tamper counts, the tamper verdict and the
 * final verdict follow (D5: any tamper error fails the run). An `error` verdict stays `error`.
 */
export function withInputFinding(
  report: ReportV1,
  loosened: readonly LoosenedInput[],
  inputFor: ReadonlyMap<string, string>,
  workflowFile: string,
): ReportV1 {
  if (loosened.length === 0 || report.tamper.some((t) => t.rule === "T08.input")) {
    return report;
  }
  const install = report.tamper.find((t) => t.rule === "T08.install" && t.file === workflowFile);
  const finding = inputFinding(loosened, inputFor, workflowFile, install?.message ?? null);
  const tamper = [...report.tamper.filter((t) => t !== install), finding].sort(byPosition);
  const errors = tamper.filter((t) => t.severity === "error").length;
  const verdict = report.summary.verdict === "error" ? "error" : "fail";
  const exitCode =
    report.summary.verdict === "error"
      ? report.summary.exitCode
      : report.run.mode === "gate"
        ? 1
        : report.summary.exitCode;
  return {
    ...report,
    tamper,
    summary: {
      ...report.summary,
      verdict,
      tamperVerdict: "fail",
      tamper: { errors, warnings: tamper.length - errors },
      exitCode,
    },
  };
}

/** `.github/workflows/<file>` from `GITHUB_WORKFLOW_REF` (`owner/repo/<path>@<ref>`). */
export function workflowPath(workflowRef: string | undefined): string {
  const match = /^[^/]+\/[^/]+\/(\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml)@/.exec(
    workflowRef ?? "",
  );
  return match?.[1] ?? ".github/workflows";
}
