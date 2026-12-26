/**
 * Severity overrides from policy (`tamper.Txx`, base ref in hook and Action mode, SEC-61) and the
 * tamper verdict (PRD FR-43). A rule left at its default keeps each finding's own severity (so
 * `T01.todo` stays a warning); a rule set to another value applies it to every finding of the
 * rule and its sub-rules; `off` drops them.
 */
import type { ConfigValue } from "../config/schema.ts";
import { TAMPER_DEFAULTS } from "../config/schema.ts";
import { comparePaths } from "../core/paths.ts";
import type { TamperFinding } from "../core/types.ts";
import type { RawFinding } from "./types.ts";

export function applySeverity(
  findings: readonly RawFinding[],
  policy: ReadonlyMap<string, ConfigValue>,
): TamperFinding[] {
  const out: TamperFinding[] = [];
  for (const f of findings) {
    const rule = (f.rule.split(".")[0] ?? f.rule) as keyof typeof TAMPER_DEFAULTS;
    const configured = policy.get(`tamper.${rule}`);
    if (configured === "off") {
      continue;
    }
    const severity =
      (configured === "error" || configured === "warn") && configured !== TAMPER_DEFAULTS[rule]
        ? configured
        : f.severity;
    out.push({ ...f, severity });
  }
  return out;
}

/** One finding per (rule, file, line, message): the same construct is never reported twice. */
export function dedupe(findings: readonly TamperFinding[]): TamperFinding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const key = `${f.rule}\0${f.file}\0${f.line}\0${f.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/** Sorted by (file, line, rule) (02 §3.1). */
export function sortFindings(findings: TamperFinding[]): TamperFinding[] {
  return findings.sort(
    (a, b) =>
      comparePaths(a.file, b.file) ||
      a.line - b.line ||
      (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) ||
      (a.message < b.message ? -1 : a.message > b.message ? 1 : 0),
  );
}

export function tamperVerdict(findings: readonly TamperFinding[]): "pass" | "warn" | "fail" {
  if (findings.some((f) => f.severity === "error")) {
    return "fail";
  }
  return findings.some((f) => f.severity === "warn") ? "warn" : "pass";
}
