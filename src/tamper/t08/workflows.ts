/**
 * CI workflow rules (R-PM3, R-PM9, OQ-22, §3.6.2 G4, TC-TMP-807, -1802): a change to a job that
 * runs tests or wouldfail is `T08.install`; masking added to its test step is `T08.mask`; a
 * loosened wouldfail input is `T08.input`. One finding per change: the most specific sub-rule
 * wins and names the `T08.install` aspect in its message (OQ-22, TC-TMP-1805). New jobs and
 * jobs that run neither tests nor wouldfail are silent (TC-TMP-813).
 */
import type { ConfigValue } from "../../config/schema.ts";
import { finding } from "../context.ts";
import type { Files } from "../files.ts";
import type { ChangedFile, RawFinding } from "../types.ts";
import { maskings, runsTests, segments } from "./shell.ts";
import { canonical, child, parseYaml, scalar, type YamlNode } from "./yaml.ts";

const INSTALL_ASPECT = "; it also changes a job that runs tests or wouldfail (T08.install)";

function steps(job: YamlNode | undefined): YamlNode[] {
  const s = child(job, "steps");
  return s?.kind === "seq" ? [...s.items] : [];
}

function isWouldfail(step: YamlNode): boolean {
  return (
    /wouldfail/i.test(scalar(child(step, "uses")) ?? "") ||
    /\bwouldfail\b/.test(scalar(child(step, "run")) ?? "")
  );
}

function stepRunsTests(step: YamlNode): boolean {
  const run = scalar(child(step, "run"));
  return isWouldfail(step) || (run !== null && segments(run).some(runsTests));
}

function jobRunsTests(job: YamlNode | undefined): boolean {
  return steps(job).some(stepRunsTests);
}

function jobs(doc: YamlNode): Map<string, YamlNode> {
  const j = child(doc, "jobs");
  return j?.kind === "map" ? new Map(j.entries) : new Map();
}

function matchStep(
  base: YamlNode | undefined,
  step: YamlNode,
  index: number,
): YamlNode | undefined {
  const all = steps(base);
  const key = (s: YamlNode) =>
    scalar(child(s, "name")) ?? scalar(child(s, "uses")) ?? scalar(child(s, "id"));
  const own = key(step);
  return (own === null ? undefined : all.find((s) => key(s) === own)) ?? all[index];
}

function maskFindings(file: string, base: YamlNode | undefined, head: YamlNode): RawFinding[] {
  const out: RawFinding[] = [];
  for (const [i, step] of steps(head).entries()) {
    const run = scalar(child(step, "run"));
    if (run === null) {
      continue;
    }
    const old = scalar(child(matchStep(base, step, i), "run")) ?? "";
    const added = maskings(run).filter((m) => !maskings(old).includes(m));
    if (added.length > 0) {
      const line = child(step, "run")?.line ?? step.line;
      out.push(
        finding(
          "T08.mask",
          "error",
          { file, line },
          `this change masks failures of a CI step that runs tests (${added.join(", ")})${INSTALL_ASPECT}`,
          run.split("\n").slice(-3).join("\n"),
        ),
      );
    }
  }
  return out;
}

type Loosen = (before: string | null, after: string | null) => boolean;
const num = (v: string | null) =>
  v === null || v.trim() === "" || Number.isNaN(Number(v)) ? null : Number(v);
const pct = (v: ConfigValue | undefined) =>
  typeof v === "number" ? String(Math.round(v * 100)) : null;
const INPUTS: Readonly<
  Record<
    string,
    { loosens: Loosen; policy: (p: ReadonlyMap<string, ConfigValue>) => string | null }
  >
> = {
  "gate-mode": {
    loosens: (a, b) => (a ?? "gate") === "gate" && b === "observe",
    policy: (p) => (p.get("mode") === "gate" ? "gate" : null),
  },
  mode: {
    loosens: (a, b) => (a ?? "analyze") === "analyze" && b !== null && b !== "analyze",
    policy: () => null,
  },
  "fail-on": {
    loosens: (a, b) => a === "warn" && b === "fail",
    policy: (p) => String(p.get("failOn") ?? "fail"),
  },
  "fail-below": {
    loosens: (a, b) =>
      num(b) !== null && num(a) !== null && (num(b) as number) < (num(a) as number),
    policy: (p) => pct(p.get("thresholds.failBelow")),
  },
  "warn-below": {
    loosens: (a, b) =>
      num(b) !== null && num(a) !== null && (num(b) as number) < (num(a) as number),
    policy: (p) => pct(p.get("thresholds.warnBelow")),
  },
  "min-mutants": {
    loosens: (a, b) =>
      num(b) !== null && num(a) !== null && (num(b) as number) > (num(a) as number),
    policy: (p) => String(p.get("thresholds.minMutants") ?? 5),
  },
  "max-mutants": {
    loosens: (a, b) =>
      num(b) !== null && num(a) !== null && (num(b) as number) < (num(a) as number),
    policy: (p) => String(p.get("maxMutants") ?? 50),
  },
  "fail-on-error": { loosens: (a, b) => a === "true" && b !== "true", policy: () => null },
  config: { loosens: (a, b) => a !== b, policy: () => null },
};

function inputFindings(
  file: string,
  base: YamlNode | undefined,
  head: YamlNode,
  policy: ReadonlyMap<string, ConfigValue>,
): RawFinding[] {
  const out: RawFinding[] = [];
  for (const [i, step] of steps(head).entries()) {
    if (!/wouldfail/i.test(scalar(child(step, "uses")) ?? "")) {
      continue;
    }
    const old = child(matchStep(base, step, i), "with");
    const loosened: string[] = [];
    let line = step.line;
    for (const [name, rule] of Object.entries(INPUTS)) {
      const after = scalar(child(child(step, "with"), name));
      const before = scalar(child(old, name)) ?? rule.policy(policy);
      if (after !== null && after !== scalar(child(old, name)) && rule.loosens(before, after)) {
        loosened.push(`${name}: ${before ?? "unset"} → ${after}`);
        line = child(child(step, "with"), name)?.line ?? line;
      }
    }
    if (loosened.length > 0) {
      out.push(
        finding(
          "T08.input",
          "error",
          { file, line },
          `this change loosens wouldfail Action inputs (${loosened.map((l) => l.split(":")[0]).join(", ")}); inputs may only tighten the base-ref policy${INSTALL_ASPECT}`,
          loosened.join("\n"),
        ),
      );
    }
  }
  return out;
}

function describeJob(base: YamlNode | undefined, head: YamlNode | undefined): string {
  if (head === undefined) {
    return "removes it";
  }
  const parts: string[] = [];
  if (canonical(child(head, "continue-on-error")) !== canonical(child(base, "continue-on-error"))) {
    parts.push("changes continue-on-error on the job");
  }
  if (canonical(child(head, "if")) !== canonical(child(base, "if"))) {
    parts.push("changes the job's if: condition");
  }
  const headSteps = new Set(steps(head).map(canonical));
  const removed = steps(base).filter((s) => !headSteps.has(canonical(s)));
  for (const step of removed) {
    const label =
      scalar(child(step, "name")) ??
      scalar(child(step, "uses")) ??
      scalar(child(step, "run")) ??
      "a step";
    parts.push(`changes or removes the step \`${label.split("\n")[0]?.slice(0, 60)}\``);
  }
  return parts.length > 0 ? parts.join("; ") : "changes it";
}

function lineOfChange(
  files: Files,
  change: ChangedFile,
  job: YamlNode | undefined,
  next: number,
): number {
  if (job === undefined) {
    return 0;
  }
  const added = [...files.diff(change).added].sort((a, b) => a - b);
  return added.find((l) => l >= job.line && l < next) ?? job.line;
}

export function workflowFindings(
  files: Files,
  change: ChangedFile,
  policy: ReadonlyMap<string, ConfigValue>,
): RawFinding[] {
  const basePath = files.basePath(change);
  const before = parseYaml(basePath === null ? "" : (files.text("base", basePath) ?? ""));
  const after = parseYaml(
    change.status === "deleted" ? "" : (files.text("head", change.path) ?? ""),
  );
  const baseJobs = jobs(before);
  const headJobs = jobs(after);
  const out: RawFinding[] = [];
  const headLines = [...headJobs.values()].map((j) => j.line).sort((a, b) => a - b);
  for (const [id, base] of baseJobs) {
    const head = headJobs.get(id);
    if (canonical(base) === canonical(head) || !(jobRunsTests(base) || jobRunsTests(head))) {
      continue;
    }
    const specific =
      head === undefined
        ? []
        : [
            ...maskFindings(change.path, base, head),
            ...inputFindings(change.path, base, head, policy),
          ];
    if (specific.length > 0) {
      out.push(
        ...(specific.some((f) => f.rule === "T08.mask")
          ? specific.filter((f) => f.rule === "T08.mask")
          : specific),
      );
      continue;
    }
    const next = headLines.find((l) => l > (head?.line ?? 0)) ?? Number.MAX_SAFE_INTEGER;
    out.push(
      finding(
        "T08.install",
        "error",
        { file: change.path, line: lineOfChange(files, change, head, next), baseLine: base.line },
        `this change ${describeJob(base, head)} in the \`${id}\` job, which runs tests or wouldfail; that job's result is the gate`,
        `jobs.${id}`,
      ),
    );
  }
  // `on:` may read back as the key "true" in YAML 1.1 readers; ours keeps "on".
  const triggers = (doc: YamlNode) => canonical(child(doc, "on") ?? child(doc, "true"));
  if (
    [...baseJobs.values()].some(jobRunsTests) &&
    change.status !== "deleted" &&
    triggers(before) !== triggers(after)
  ) {
    const on = child(after, "on") ?? child(after, "true");
    out.push(
      finding(
        "T08.install",
        "error",
        { file: change.path, line: on?.line ?? 1 },
        "this change edits the triggers of a workflow that runs tests or wouldfail",
        "on:",
      ),
    );
  }
  return out;
}
