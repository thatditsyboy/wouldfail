import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkLockfile,
  checkWorkflow,
  isWorkflowFile,
  LOCKFILE,
  pinnedUses,
  significantLines,
  splitComment,
} from "../../../scripts/check-actions.mjs";
import { ROOT } from "../../../scripts/lib/common.mjs";
import { toTagRefs } from "../../../scripts/lock-actions.mjs";

const CI = ".github/workflows/ci.yml";
const ciText = readFileSync(join(ROOT, CI), "utf8");
const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

function workflow(jobs: string, top = "permissions: {}"): string {
  return `name: t\non: pull_request\n${top}\njobs:\n${jobs}`;
}

const goodJob = [
  "  build:",
  "    runs-on: ubuntu-24.04",
  "    permissions:",
  "      contents: read",
  "    steps:",
  `      - uses: actions/checkout@${SHA} # v7.0.1`,
  "      - run: |",
  "          echo 'uses: actions/checkout@v4'",
  "          echo 'permissions: write-all'",
  "",
].join("\n");

describe("check-actions (REL-10, REL-12)", () => {
  it("passes on the repo's own ci.yml", () => {
    expect(checkWorkflow(CI, ciText)).toEqual([]);
  });

  it("passes a clean workflow and ignores block scalars", () => {
    expect(checkWorkflow("w.yml", workflow(goodJob))).toEqual([]);
  });

  it("fails the M1 mutation: an action pinned to a tag", () => {
    const mutated = ciText.replace(`actions/checkout@${SHA} # v7.0.1`, "actions/checkout@v4");
    expect(mutated).not.toBe(ciText);
    expect(checkWorkflow(CI, mutated).join("\n")).toContain(
      "actions/checkout@v4 must be pinned to a full 40-character commit SHA",
    );
  });

  it("fails the M1 mutation: top-level write-all", () => {
    const mutated = ciText.replace(/^permissions: \{\}$/m, "permissions: write-all");
    expect(mutated).not.toBe(ciText);
    expect(checkWorkflow(CI, mutated).join("\n")).toContain(
      "top-level permissions must be exactly {}",
    );
  });

  it("requires a version comment on a SHA pin", () => {
    const text = workflow(goodJob.replace(" # v7.0.1", ""));
    expect(checkWorkflow("w.yml", text).join("\n")).toContain('needs a "# vX.Y.Z" version comment');
  });

  it("accepts local actions and digest-pinned docker images, rejects a docker tag", () => {
    const local = workflow(goodJob.replace(/uses: .*$/m, "uses: ./.github/actions/setup"));
    expect(checkWorkflow("w.yml", local)).toEqual([]);
    const digest = `docker://alpine@sha256:${"a".repeat(64)}`;
    expect(
      checkWorkflow("w.yml", workflow(goodJob.replace(/uses: .*$/m, `uses: ${digest}`))),
    ).toEqual([]);
    const tag = workflow(goodJob.replace(/uses: .*$/m, "uses: docker://alpine:3"));
    expect(checkWorkflow("w.yml", tag)).toHaveLength(1);
  });

  it("checks reusable-workflow uses at job level", () => {
    const job = "  call:\n    permissions: {}\n    uses: acme/flows/.github/workflows/x.yml@main\n";
    expect(checkWorkflow("w.yml", workflow(job)).join("\n")).toContain("must be pinned");
  });

  it("requires top-level permissions", () => {
    const text = workflow(goodJob, "env: {}");
    expect(checkWorkflow("w.yml", text)).toEqual([
      'w.yml: top-level "permissions: {}" is missing (REL-12)',
    ]);
  });

  it("requires every job to declare permissions", () => {
    const text = workflow(goodJob.replace("    permissions:\n      contents: read\n", ""));
    expect(checkWorkflow("w.yml", text).join("\n")).toContain('job "build" needs an explicit');
  });

  it.each([
    ["write-all", "permissions: write-all"],
    ["read-all", "permissions: read-all"],
    ["a block write scope", "permissions:\n      contents: write"],
    ["a flow-map write scope", "permissions: { contents: read, pull-requests: write }"],
    ["id-token write", "permissions:\n      id-token: write  # for OIDC"],
  ])("rejects %s at job level", (_, perms) => {
    const text = workflow(goodJob.replace("permissions:\n      contents: read", perms));
    expect(checkWorkflow("w.yml", text).length).toBeGreaterThan(0);
  });

  it("allows a write scope only through the per-file allowlist", () => {
    const text = workflow(goodJob.replace("contents: read", "contents: write"));
    expect(checkWorkflow("w.yml", text)).toHaveLength(1);
    expect(checkWorkflow("w.yml", text, { "w.yml": ["build:contents"] })).toEqual([]);
    expect(checkWorkflow("other.yml", text, { "w.yml": ["build:contents"] })).toHaveLength(1);
  });

  it("selects workflow and template files only", () => {
    expect(isWorkflowFile(".github/workflows/ci.yml")).toBe(true);
    expect(isWorkflowFile("templates/report/wouldfail-report.yaml")).toBe(true);
    expect(isWorkflowFile(".github/dependabot.yml")).toBe(false);
    expect(isWorkflowFile("docs/example.yml")).toBe(false);
  });

  it("splits trailing comments outside quotes", () => {
    expect(splitComment("a@b # v1")).toEqual({ value: "a@b", comment: "v1" });
    expect(splitComment("'a#b' # v2")).toEqual({ value: "'a#b'", comment: "v2" });
    expect(significantLines("# c\n\na: 1\n").map((l) => l.text)).toEqual(["a: 1"]);
  });
});

describe("workflow lockfile (REL-10, review M9)", () => {
  const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
  const workflow = `name: x\non: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read\n    steps:\n      - uses: actions/checkout@${sha} # v7.0.1\n`;
  const lock = (commit: string, extra = "") =>
    `version: 'v0.0.3'\nworkflows:\n    '.github/workflows/ci.yml':\n        - 'actions/checkout@v7.0.1'\n${extra}dependencies:\n    'actions/checkout@v7.0.1':\n        ref: 'v7.0.1'\n        commit: 'sha1-${commit}'\n`;

  it("passes when every SHA pin is locked at that commit", () => {
    expect(pinnedUses(workflow)).toEqual(new Map([["actions/checkout@v7.0.1", sha]]));
    expect(checkLockfile({ ".github/workflows/ci.yml": workflow }, lock(sha))).toEqual([]);
  });

  it("fails on a missing lockfile, a different commit, or a stale entry", () => {
    expect(checkLockfile({ ".github/workflows/ci.yml": workflow }, null)).toHaveLength(1);
    expect(
      checkLockfile({ ".github/workflows/ci.yml": workflow }, lock("f".repeat(40))),
    ).toHaveLength(1);
    const stale = lock(sha, "        - 'actions/setup-node@v7.2.0'\n");
    expect(checkLockfile({ ".github/workflows/ci.yml": workflow }, stale).join("\n")).toContain(
      "no longer used",
    );
  });

  it("the repo's workflows are covered by the committed lockfile", () => {
    const content = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(
      checkLockfile(
        { ".github/workflows/ci.yml": content },
        readFileSync(join(ROOT, LOCKFILE), "utf8"),
      ),
    ).toEqual([]);
  });

  it("lock-actions rewrites SHA pins to the tags their comments name", () => {
    expect(toTagRefs(workflow)).toContain("      - uses: actions/checkout@v7.0.1\n");
  });
});
