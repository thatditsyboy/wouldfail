// TC-ACT-032 (contents of thatditsyboy/wouldfail-action), REL-10/12/22 and SEC-01..05 for its
// workflows, and the README's templates against templates/ (they are the same text).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkLockfile, checkWorkflow } from "../../../scripts/check-actions.mjs";
import { ROOT } from "../../../scripts/lib/common.mjs";

const DIR = join(ROOT, "action-repo");
const WORKFLOWS = ["release.yml", "verify.yml", "scorecard.yml"];
const read = (rel: string) => readFileSync(join(DIR, rel), "utf8");

/** The write scopes each action-repo job needs (proposed WRITE_ALLOWLIST entries). */
const ALLOW: Record<string, readonly string[]> = {
  "action-repo/.github/workflows/release.yml": [
    "release:contents",
    "release:id-token",
    "release:attestations",
    "move-v0:contents",
  ],
  "action-repo/.github/workflows/verify.yml": [],
  "action-repo/.github/workflows/scorecard.yml": ["analysis:security-events", "analysis:id-token"],
};

function files(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
  );
}

/** `${{ }}` inside a run: script (inline or block), which zizmor's template-injection flags. */
function expressionsInRun(text: string): number[] {
  const hits: number[] = [];
  let runIndent = -1;
  text.split("\n").forEach((line, i) => {
    const indent = line.length - line.trimStart().length;
    if (runIndent >= 0 && line.trim() !== "" && indent <= runIndent) {
      runIndent = -1;
    }
    const run = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (run !== null) {
      runIndent = (run[1] ?? "").length;
      if ((run[2] ?? "").includes("${{")) {
        hits.push(i + 1);
      }
    } else if (runIndent >= 0 && line.includes("${{")) {
      hits.push(i + 1);
    }
  });
  return hits;
}

function yamlBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
}

function withoutComments(text: string): string[] {
  return text.split("\n").filter((l) => !l.trim().startsWith("#") && l.trim() !== "");
}

describe("action repo contents (TC-ACT-032)", () => {
  it("has exactly the files PLAN §4.3 lists, and no dist/", () => {
    expect(files(DIR).sort()).toEqual(
      [
        ".github/dependabot.yml",
        ".github/workflows/actions.lock",
        ".github/workflows/release.yml",
        ".github/workflows/scorecard.yml",
        ".github/workflows/verify.yml",
        "CODEOWNERS",
        "LICENSE",
        "README.md",
        "SECURITY.md",
        "THIRD_PARTY_NOTICES.md",
        "action.yml",
      ].sort(),
    );
    expect(read("LICENSE")).toBe(readFileSync(join(ROOT, "LICENSE"), "utf8"));
  });

  it("CODEOWNERS covers everything, action.yml and dist/", () => {
    const owners = read("CODEOWNERS");
    for (const path of ["*", "/action.yml", "/dist/", "/.github/"]) {
      expect(owners).toMatch(
        new RegExp(`^${path.replace(/[*.]/g, "\\$&")}\\s+@thatditsyboy$`, "m"),
      );
    }
  });

  it("action.yml loads: no template expression in metadata text, a short Marketplace description", () => {
    // The runner parses action.yml as a template; `${{ }}` is allowed only in input defaults, and
    // anywhere else (a description) fails the manifest.
    const action = read("action.yml");
    const outsideDefaults = action.split("\n").filter((l) => !/^\s+default:/.test(l));
    expect(outsideDefaults.filter((l) => l.includes("${{"))).toEqual([]);
    const description = /^description: (.*)$/m.exec(action)?.[1] ?? "";
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(125);
  });

  it("never uses pull_request_target or repository secrets", () => {
    for (const rel of files(DIR)) {
      const text = read(rel);
      expect(text, rel).not.toMatch(/secrets\./);
      for (const line of text.split("\n").filter((l) => l.includes("pull_request_target"))) {
        expect(line, rel).toMatch(/Do not/);
      }
    }
  });
});

describe("action repo workflows (REL-10, REL-12, REL-22, SEC-03)", () => {
  for (const name of WORKFLOWS) {
    const rel = `.github/workflows/${name}`;
    const text = read(rel);

    it(`${name}: SHA pins, permissions {} at the top, least-privilege jobs`, () => {
      expect(checkWorkflow(`action-repo/${rel}`, text, ALLOW)).toEqual([]);
    });

    it(`${name}: every job has a timeout and every checkout drops its credentials`, () => {
      const jobs = text
        .slice(text.indexOf("\njobs:\n"))
        .split(/\n(?= {2}[a-z0-9-]+:\n)/)
        .slice(1);
      expect(jobs.length).toBeGreaterThan(0);
      for (const job of jobs) {
        expect(job).toMatch(/\n {4}timeout-minutes: \d+\n/);
      }
      const checkouts = text.split("uses: actions/checkout@").slice(1);
      for (const step of checkouts) {
        expect(step.split(/\n {6}- /)[0]).toMatch(/persist-credentials: false/);
      }
    });

    it(`${name}: no expression is interpolated into a run script`, () => {
      expect(expressionsInRun(text)).toEqual([]);
    });
  }

  it("release.yml matches §4.3: dispatch input, environment, no caches, attest, draft, v0 job", () => {
    const text = read(".github/workflows/release.yml");
    expect(text).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}version:/);
    expect(text.match(/environment: action-release/g)).toHaveLength(2);
    expect(text).not.toMatch(/actions\/cache|cache: (?!false)|\bcache-dependency-path/);
    expect(text).toContain("package-manager-cache: false");
    expect(text).toContain(
      "--repo thatditsyboy/wouldfail \\\n              --signer-workflow thatditsyboy/wouldfail/.github/workflows/release.yml",
    );
    expect(text).toContain("npm ci --ignore-scripts");
    // Review M4: the job with write scopes runs no repository code (no checkout, no npm).
    const writeJob = text.slice(text.indexOf("\n  release:"), text.indexOf("\n  move-v0:"));
    expect(writeJob).toContain("contents: write");
    expect(writeJob).not.toMatch(/actions\/checkout|npm |node scripts/);
    expect(text.slice(0, text.indexOf("\n  release:"))).not.toMatch(/: write/);
    // P9-R2: the computed release commit must equal the SHA the npm package pins.
    expect(text).toContain('if [ "$sha" != "$pinned" ]; then');
    expect(writeJob).toContain('if [ "$made" != "$SHA" ]; then');
    expect(text).toContain("--draft --verify-tag");
    expect(text).toMatch(/move-v0:\n(?: {4}.*\n)* {4}if: \$\{\{ !inputs\.breaking \}\}/);
    // The compare step runs before the commit, attestation, tag and release steps.
    const order = [
      "action-release.mjs compare",
      "commit-sha",
      "attest-build-provenance",
      'push "$remote"',
      "gh release create",
    ];
    const at = order.map((s) => text.indexOf(s));
    expect(at.every((n) => n > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("verify.yml fails dist/ changes on PRs and rebuilds the latest tag weekly", () => {
    const text = read(".github/workflows/verify.yml");
    expect(text).toMatch(/pull_request:/);
    expect(text).toMatch(/schedule:\n {4}- cron:/);
    expect(text).toContain('git diff --name-only "$BASE_SHA" HEAD -- dist');
    expect(text).toContain("commit-sha --tree");
  });

  it("every pin is in the action repo's actions.lock", () => {
    // check-actions keys a pin by its full path; the lockfile keys `owner/repo` (see the report:
    // github/codeql-action/upload-sarif is locked as github/codeql-action).
    const workflows = Object.fromEntries(
      WORKFLOWS.map((name) => [
        `.github/workflows/${name}`,
        read(`.github/workflows/${name}`).replace(/(uses: [^/@\s]+\/[^/@\s]+)\/[^@\s]+@/g, "$1@"),
      ]),
    );
    expect(checkLockfile(workflows, read(".github/workflows/actions.lock"))).toEqual([]);
  });
});

describe("action repo README (REL-21, R-PM3)", () => {
  const readme = read("README.md");

  it("leads with the SHA pin and calls v0 mutable", () => {
    expect(readme.indexOf("@<SHA> # v<VERSION>")).toBeLessThan(readme.indexOf("`v0`"));
    expect(readme).toMatch(/\*\*mutable\*\*/);
    expect(readme.split("\n").length).toBeLessThanOrEqual(160);
  });

  it("shows Template A exactly as templates/wouldfail.yml (comments aside)", () => {
    const [templateA] = yamlBlocks(readme).filter((b) => b.startsWith("name: wouldfail\n"));
    const source = readFileSync(join(ROOT, "templates", "wouldfail.yml"), "utf8");
    expect(withoutComments(templateA ?? "")).toEqual(withoutComments(source));
  });

  it("shows Template C's badge job exactly as templates/wouldfail-badge.yml", () => {
    const [badge] = yamlBlocks(readme).filter((b) => b.startsWith("  badge:\n"));
    const source = withoutComments(
      readFileSync(join(ROOT, "templates", "wouldfail-badge.yml"), "utf8"),
    );
    const excerpt = withoutComments(badge ?? "");
    const start = source.indexOf(excerpt[0] ?? "");
    expect(start).toBeGreaterThan(0);
    expect(source.slice(start, start + excerpt.length)).toEqual(excerpt);
  });

  it("states that the gate is authoritative only with code-owner review on workflows", () => {
    expect(readme).toMatch(
      /authoritative only when changes to\s+`\.github\/workflows\/\*\*` need a code-owner review/,
    );
  });
});
