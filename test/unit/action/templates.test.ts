/**
 * Template lint (TC-INI-003, N-PM-8, TC-SEC-101, TC-ACT-035, TC-ACT-016 docs grep; SEC-01..05,
 * R-PM3). Line-based: our templates use one plain style, which scripts/check-actions.mjs already
 * relies on for the SHA-pin and permission checks.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findJobs, significantLines } from "../../../scripts/check-actions.mjs";
import { createFixture } from "../cli/init-fixture.ts";

const ROOT = join(import.meta.dirname, "../../..");
const TEMPLATES = ["templates/wouldfail.yml", "templates/wouldfail-badge.yml"];
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const INSTALL =
  /^(?:-\s+)?run:\s*(?:npm (?:ci|install|i)\b|pnpm (?:install|i)\b|yarn(?: install)?\s*$|pip install|uv sync|bun install)/;

function jobs(path: string) {
  const lines = significantLines(read(path));
  return findJobs(lines).jobs.map((job) => ({ ...job, text: job.children.map((l) => l.text) }));
}

describe("workflow templates", () => {
  it("TC-INI-003 / SEC-01 no job both analyzes and holds a write permission", () => {
    for (const path of TEMPLATES) {
      for (const job of jobs(path)) {
        const analyzes = job.text.some((t) => /^mode: (?:analyze|precheck)$/.test(t));
        const writes = job.text.some((t) => /^[a-z-]+: write\b/.test(t));
        expect(analyzes && writes, `${path} ${job.name}`).toBe(false);
      }
    }
  });

  it("N-PM-8 / R-PM3 a precheck step comes before the first install step in every job that installs", () => {
    for (const path of TEMPLATES) {
      for (const job of jobs(path)) {
        const install = job.text.findIndex((t) => INSTALL.test(t));
        if (install === -1) {
          continue;
        }
        const precheck = job.text.indexOf("mode: precheck");
        expect(precheck, `${path} ${job.name}`).toBeGreaterThan(-1);
        expect(precheck).toBeLessThan(install);
      }
    }
  });

  it("TC-SEC-101 / SEC-03 / SEC-04 checkout never persists credentials; no cache after mutants", () => {
    for (const path of TEMPLATES) {
      const text = read(path);
      const checkouts = text.match(/uses: actions\/checkout@/g)?.length ?? 0;
      const off = text.match(/persist-credentials: false/g)?.length ?? 0;
      expect(off, path).toBe(checkouts);
      expect(text, path).not.toMatch(/actions\/cache|cache: npm|save-always/);
    }
  });

  it("TC-ACT-035 / SEC-09 timeouts, top-level permissions {} and the PR concurrency group", () => {
    for (const path of TEMPLATES) {
      expect(read(path)).toMatch(/^permissions: \{\}$/m);
      for (const job of jobs(path)) {
        const minutes = Number(
          /^timeout-minutes: (\d+)$/.exec(
            job.text.find((t) => t.startsWith("timeout-minutes")) ?? "",
          )?.[1],
        );
        expect(minutes, `${path} ${job.name}`).toBe(job.name === "analyze" ? 30 : 5);
      }
    }
    expect(read("templates/wouldfail.yml")).toContain(
      "group: wouldfail-${{ github.event.pull_request.number }}",
    );
  });

  it("SEC-05 / D14 / OQ-10 / OQ-11 never pull_request_target, workflow_run or a privileged-trigger input", () => {
    const docs = readdirSync(join(ROOT, "docs"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `docs/${f}`);
    const shipped = [...TEMPLATES, "action-repo/action.yml", "action-repo/README.md"];
    for (const path of shipped.filter((p) => existsSync(join(ROOT, p)))) {
      const text = read(path);
      expect(text, path).not.toMatch(/^\s*(?:pull_request_target|workflow_run):/m);
      expect(text, path).not.toMatch(/privileged/i);
    }
    for (const path of docs) {
      expect(read(path), path).not.toMatch(/on:\s*\n\s*pull_request_target/);
    }
  });

  it("D16 / FR-64 the report job is same-repo only, has no checkout and reads the analyze result", () => {
    const report = jobs("templates/wouldfail.yml").find((j) => j.name === "report");
    expect(report?.text).toContain(
      "if: always() && github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(report?.text.some((t) => t.includes("actions/checkout"))).toBe(false);
    expect(report?.text.some((t) => t.startsWith("actions: read"))).toBe(true);
    const badge = jobs("templates/wouldfail-badge.yml").find((j) => j.name === "badge");
    expect(badge?.text.some((t) => t.includes("actions/checkout"))).toBe(false);
    expect(read("templates/wouldfail-badge.yml")).toContain("branches: [<DEFAULT_BRANCH>]");
  });

  it("M2 the badge job runs after a failed analyze job (never after a cancelled run) and reads its conclusion", () => {
    const badge = jobs("templates/wouldfail-badge.yml").find((j) => j.name === "badge");
    expect(badge?.text).toContain("needs: analyze");
    expect(badge?.text).toContain("if: ${{ !cancelled() }}");
    expect(badge?.text.some((t) => t.startsWith("actions: read"))).toBe(true);
  });

  it("P7-15 the analyze job hands its run-nonce to report and badge as a job output", () => {
    for (const [path, next] of [
      ["templates/wouldfail.yml", "report"],
      ["templates/wouldfail-badge.yml", "badge"],
    ] as const) {
      const all = jobs(path);
      const analyze = all.find((j) => j.name === "analyze");
      expect(analyze?.text, path).toContain(
        "run-nonce: ${{ steps.wf.outputs.run-nonce || steps.precheck.outputs.run-nonce }}",
      );
      expect(analyze?.text).toContain("- id: precheck");
      expect(analyze?.text).toContain("- id: wf");
      expect(all.find((j) => j.name === next)?.text).toContain(
        "run-nonce: ${{ needs.analyze.outputs.run-nonce }}",
      );
    }
  });

  it("M-18 analyze checks out the PR head SHA with full history", () => {
    const text = read("templates/wouldfail.yml");
    expect(text).toContain("ref: ${{ github.event.pull_request.head.sha }}");
    expect(text).toContain("fetch-depth: 0");
    expect(text).not.toMatch(/gate-mode/);
  });

  it("TC-INI-001 init --github writes analyze with exactly `contents: read` and no token (literal expectations)", () => {
    const fx = createFixture();
    try {
      fx.write("package.json", "{}");
      fx.write("package-lock.json", "{}");
      const result = fx.run(["init", "--github"], {
        git: { remote: "git@github.com:acme/api.git", originHead: "refs/remotes/origin/main" },
      });
      expect(result.code, result.stderr).toBe(0);
      const text = fx.read(".github/workflows/wouldfail.yml") ?? "";
      const lines = text.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
      /** A job's lines, from `  <name>:` to the next job. */
      const job = (name: string) => {
        const start = lines.indexOf(`  ${name}:`);
        const end = lines.findIndex((l, i) => i > start && /^ {2}[a-z]+:$/.test(l));
        return lines.slice(start, end === -1 ? undefined : end);
      };
      /** The lines under a job's `permissions:`, comments dropped. */
      const permissions = (block: readonly string[]) => {
        const at = block.indexOf("    permissions:");
        const out: string[] = [];
        for (const line of block.slice(at + 1)) {
          if (!line.startsWith("      ")) {
            break;
          }
          out.push(line.replace(/\s+#.*$/, "").trim());
        }
        return out;
      };
      expect(lines).toContain("permissions: {}");
      expect(lines).toContain("    types: [opened, synchronize, reopened]");
      const analyze = job("analyze");
      expect(permissions(analyze)).toEqual(["contents: read"]);
      expect(analyze.join("\n")).not.toMatch(/github-token|secrets\.|GITHUB_TOKEN/);
      expect(analyze).toContain("          ref: ${{ github.event.pull_request.head.sha }}");
      expect(analyze).toContain("          fetch-depth: 0");
      expect(analyze).toContain("          persist-credentials: false");
      expect(analyze).toContain("          mode: analyze");
      expect(analyze.some((l) => /^ {4}timeout-minutes: \d+$/.test(l))).toBe(true);
      const report = job("report");
      expect(permissions(report)).toEqual(["actions: read", "pull-requests: write"]);
      expect(report).toContain(
        "    if: always() && github.event.pull_request.head.repo.full_name == github.repository",
      );
      expect(report).toContain("          github-token: ${{ github.token }}");
      expect(report.join("\n")).not.toContain("actions/checkout");
      expect(text).not.toMatch(/gate-mode|labeled|pull_request_target/);
      const pins = text.match(/uses: thatditsyboy\/wouldfail-action@\S+ # v\S+/g) ?? [];
      expect(pins.length).toBe(3);
      for (const pin of pins) {
        expect(pin).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
      }
    } finally {
      fx.cleanup();
    }
  });
});
