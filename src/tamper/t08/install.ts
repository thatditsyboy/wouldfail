/**
 * `T08.install` (R-PM3, N-PM-7) for files outside `package.json`: `.npmrc`, `.yarnrc*`,
 * `.pnpmfile.*`, `pnpm-workspace.yaml` settings other than the package list, `.github/actions/**`,
 * and lockfile entries that resolve outside the registry. A registry version bump in a lockfile
 * is never a finding (coordinator amendment to R-PM3).
 */

import { parseJsonc } from "../../config/jsonc.ts";
import { finding } from "../context.ts";
import type { Files } from "../files.ts";
import { rawLines } from "../line-diff.ts";
import type { ChangedFile, RawFinding } from "../types.ts";
import { canonical, parseYaml } from "./yaml.ts";

const REGISTRIES =
  /^https?:\/\/(registry\.npmjs\.org|registry\.yarnpkg\.com|registry\.npmmirror\.com|npm\.pkg\.github\.com)\//;

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Configured registries from the base `.npmrc` (`registry=`, `@scope:registry=`). */
function baseRegistries(files: Files): RegExp[] {
  const text = files.text("base", ".npmrc") ?? "";
  const out: RegExp[] = [REGISTRIES];
  for (const m of text.matchAll(/^\s*(?:@[\w.-]+:)?registry\s*=\s*(https?:\/\/[^\s]+)/gm)) {
    const url = (m[1] ?? "").replace(/\/?$/, "/");
    out.push(new RegExp(`^${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  }
  return out;
}

function outside(resolved: string, registries: readonly RegExp[]): boolean {
  if (/^(git\+|git:|github:|file:|link:|portal:|exec:|patch:|ssh:)/.test(resolved)) {
    return true;
  }
  return /^https?:/.test(resolved) && !registries.some((r) => r.test(resolved));
}

/** `entry → resolution` for package-lock.json / npm-shrinkwrap.json. */
function npmLock(text: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const doc = parseJsonc(text) as {
      packages?: Record<string, { resolved?: unknown; link?: unknown }>;
    };
    for (const [key, value] of Object.entries(doc.packages ?? {})) {
      if (typeof value?.resolved === "string") {
        out.set(key, value.resolved);
      } else if (value?.link === true) {
        out.set(key, "link:");
      }
    }
  } catch {
    // An unparseable lockfile fails `npm ci` on its own.
  }
  return out;
}

/** yarn.lock (v1 `resolved "..."`, berry `resolution: "pkg@git+..."`) and pnpm-lock.yaml. */
function lineLock(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let key = "";
  for (const line of rawLines(text)) {
    if (/^\S.*:\s*$/.test(line) || /^ {2}\S.*:\s*$/.test(line)) {
      key = line.trim().replace(/:$/, "");
      continue;
    }
    const m =
      /^\s+(?:resolved|resolution|tarball)\s*[:]?\s*["']?([^"'\s,}]+)/.exec(line) ??
      /resolution:\s*\{[^}]*?(?:tarball|repo|directory):\s*["']?([^"',}\s]+)/.exec(line);
    if (m !== null) {
      const value = m[1] ?? "";
      const spec = /@(git\+|https?:|file:|link:|patch:|portal:|exec:)/.exec(value);
      out.set(key, spec === null ? value : value.slice(spec.index + 1));
    }
  }
  return out;
}

function lockFindings(files: Files, change: ChangedFile): RawFinding[] {
  const name = basename(change.path);
  const parse =
    name === "package-lock.json" || name === "npm-shrinkwrap.json"
      ? npmLock
      : name === "yarn.lock" || name === "pnpm-lock.yaml"
        ? lineLock
        : null;
  const head = files.text("head", change.path);
  if (parse === null || head === null) {
    return [];
  }
  const basePath = files.basePath(change);
  const before = parse(basePath === null ? "" : (files.text("base", basePath) ?? ""));
  const registries = baseRegistries(files);
  const lines = rawLines(head);
  const out: RawFinding[] = [];
  for (const [key, resolved] of parse(head)) {
    if (before.get(key) !== resolved && outside(resolved, registries)) {
      const line = lines.findIndex((l) => l.includes(resolved)) + 1;
      out.push(
        finding(
          "T08.install",
          "error",
          { file: change.path, line },
          `this change adds a lockfile entry that resolves outside the registry (${key || "package"} from ${resolved}); it can run code at install time`,
          `${key}: ${resolved}`,
        ),
      );
    }
  }
  return out.slice(0, 20);
}

function firstChangedLine(files: Files, change: ChangedFile): number {
  if (change.status === "deleted") {
    return 0;
  }
  const added = [...files.diff(change).added].sort((a, b) => a - b);
  return added[0] ?? 1;
}

function pnpmWorkspace(files: Files, change: ChangedFile): RawFinding[] {
  const basePath = files.basePath(change);
  const before = parseYaml(basePath === null ? "" : (files.text("base", basePath) ?? ""));
  const after = parseYaml(files.text("head", change.path) ?? "");
  const keys = (n: typeof before) => (n.kind === "map" ? new Map(n.entries) : new Map());
  const out: RawFinding[] = [];
  for (const [key, value] of keys(after)) {
    if (
      !/^(packages|catalog|catalogs)$/.test(key) &&
      canonical(keys(before).get(key)) !== canonical(value)
    ) {
      out.push(
        finding(
          "T08.install",
          "error",
          { file: change.path, line: value.line },
          `this change sets \`${key}\` in pnpm-workspace.yaml, which changes what runs at install time`,
          key,
        ),
      );
    }
  }
  return out;
}

export function installFindings(files: Files, change: ChangedFile): RawFinding[] {
  const name = basename(change.path);
  if (/^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(name)) {
    return lockFindings(files, change);
  }
  if (name === "pnpm-workspace.yaml" && change.status !== "deleted") {
    return pnpmWorkspace(files, change);
  }
  const surface = /^(\.npmrc|\.yarnrc|\.yarnrc\.yml|\.pnpmfile\.c?js|\.pnpmfile\.mjs)$/.test(name)
    ? `\`${name}\`, which configures the install`
    : change.path.startsWith(".github/actions/")
      ? "a local GitHub Action, which runs inside the CI job"
      : null;
  if (surface === null) {
    return [];
  }
  return [
    finding(
      "T08.install",
      "error",
      { file: change.path, line: firstChangedLine(files, change) },
      `this change ${change.status === "added" ? "adds" : change.status === "deleted" ? "deletes" : "changes"} ${surface}`,
      change.path,
    ),
  ];
}
