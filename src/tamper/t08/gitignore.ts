/**
 * T08 for `.gitignore` changes that hide source (premortem M18, N-PM-33 ph5 part): a change to a
 * `.gitignore` that newly ignores an existing file with a mutable extension is an error, because
 * an ignored, untracked file is outside the range, the scope and the sandbox. Patterns follow
 * gitignore rules: per directory, `!` negation, last match wins, a `/` anchors the pattern.
 */

import { finding, type RuleContext } from "../context.ts";
import { langOf } from "../files.ts";
import { globMatcher } from "../glob.ts";
import { rawLines } from "../line-diff.ts";
import { dirOf } from "../resolve.ts";
import type { RawFinding } from "../types.ts";

const DEPENDENCY_SEGMENTS =
  /(^|\/)(node_modules|\.venv|venv|site-packages|\.git|dist|build|__pycache__)\//;

interface Rule {
  readonly negate: boolean;
  readonly match: (path: string) => boolean;
  readonly line: number;
  readonly text: string;
}

function compile(dir: string, raw: string, line: number): Rule | null {
  let text = raw.endsWith("\\ ") ? raw : raw.trimEnd();
  if (text === "" || text.startsWith("#")) {
    return null;
  }
  const negate = text.startsWith("!");
  text = negate ? text.slice(1) : text.replace(/^\\([#!])/, "$1");
  const dirOnly = text.endsWith("/");
  text = text.replace(/\/+$/, "");
  const anchored = text.includes("/");
  const pattern = text.replace(/^\//, "");
  const prefix = dir === "" ? "" : `${dir}/`;
  const base = anchored ? `${prefix}${pattern}` : `${prefix}**/${pattern}`;
  const globs = dirOnly ? [`${base}/**`] : [base, `${base}/**`];
  const match = globMatcher(globs);
  return { negate, match, line, text: raw.trim() };
}

function rulesOf(ctx: RuleContext, side: "base" | "head"): Rule[] {
  const paths = side === "base" ? ctx.files.basePaths() : ctx.files.headPaths();
  const out: Rule[] = [];
  const ignoreFiles = [...paths]
    .filter((p) => p === ".gitignore" || p.endsWith("/.gitignore"))
    .sort((a, b) => a.length - b.length);
  for (const file of ignoreFiles) {
    const text = ctx.files.text(side, file) ?? "";
    for (const [i, raw] of rawLines(text).entries()) {
      const rule = compile(dirOf(file), raw, i + 1);
      if (rule !== null) {
        out.push({ ...rule, text: `${file}:${i + 1}: ${rule.text}` });
      }
    }
  }
  return out;
}

/** The last rule that decides `path`, if it ignores it. */
function ignoredBy(rules: readonly Rule[], path: string): Rule | null {
  let decided: Rule | null = null;
  for (const rule of rules) {
    if (rule.match(path)) {
      decided = rule;
    }
  }
  return decided === null || decided.negate ? null : decided;
}

export function gitignoreFindings(ctx: RuleContext): RawFinding[] {
  const changedIgnore = ctx.input.changes.filter(
    (c) => c.path === ".gitignore" || c.path.endsWith("/.gitignore"),
  );
  if (changedIgnore.length === 0) {
    return [];
  }
  const hidden = ctx.input.source
    .ignoredUntracked()
    .filter((p) => langOf(p) !== null && !DEPENDENCY_SEGMENTS.test(p));
  if (hidden.length === 0) {
    return [];
  }
  const base = rulesOf(ctx, "base");
  const head = rulesOf(ctx, "head");
  const byRule = new Map<Rule, string[]>();
  for (const path of hidden) {
    const rule = ignoredBy(head, path);
    if (rule !== null && ignoredBy(base, path) === null) {
      byRule.set(rule, [...(byRule.get(rule) ?? []), path]);
    }
  }
  const out: RawFinding[] = [];
  for (const [rule, paths] of byRule) {
    const file = rule.text.slice(0, rule.text.indexOf(":"));
    const shown =
      paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
    out.push(
      finding(
        "T08",
        "error",
        { file, line: rule.line },
        `this change ignores ${shown}, so ${paths.length === 1 ? "that file is" : "those files are"} outside the check while still able to be committed`,
        rule.text,
      ),
    );
  }
  return out.slice(0, 20);
}
