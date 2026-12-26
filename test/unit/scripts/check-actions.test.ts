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
  const entry = (key: string, commit: string, ref = "v7.0.1") =>
    `    '${key}':\n        ref: '${ref}'\n        commit: 'sha1-${commit}'\n`;
  const lockfile = (key: string, deps: string, extra = "") =>
    `version: 'v0.0.3'\nworkflows:\n    '.github/workflows/ci.yml':\n        - '${key}'\n${extra}dependencies:\n${deps}`;
  const lock = (commit: string, extra = "") =>
    lockfile(`actions/checkout@${sha}`, entry(`actions/checkout@${sha}`, commit), extra);
  const ci = (content: string, text: string | null) =>
    checkLockfile({ ".github/workflows/ci.yml": content }, text);

  it("passes when every SHA pin has an entry keyed by that SHA, at that commit and tag", () => {
    expect(pinnedUses(workflow)).toEqual(new Map([[`actions/checkout@${sha}`, "v7.0.1"]]));
    expect(ci(workflow, lock(sha))).toEqual([]);
  });

  it("fails on a lockfile keyed by the tag, which GitHub refuses with startup_failure", () => {
    // The lockfile main carried until Dec 26: right commit, but keyed `owner/repo@vX.Y.Z`.
    const byTag = lockfile("actions/checkout@v7.0.1", entry("actions/checkout@v7.0.1", sha));
    expect(ci(workflow, byTag).join("\n")).toContain(
      `actions/checkout@${sha} has no entry keyed by that SHA`,
    );
  });

  it("keys a sub-path action under owner/repo with the SHA as written", () => {
    const codeql = "915412ff23e8b7659517e607487dbeae018f2934";
    const sub = workflow.replace(
      `actions/checkout@${sha} # v7.0.1`,
      `github/codeql-action/init@${codeql} # v4.39.5`,
    );
    expect(pinnedUses(sub)).toEqual(new Map([[`github/codeql-action@${codeql}`, "v4.39.5"]]));
    const key = `github/codeql-action@${codeql}`;
    expect(ci(sub, lockfile(key, entry(key, codeql, "v4.39.5")))).toEqual([]);
  });

  it("fails on a missing lockfile, a different commit, another tag, or a stale entry", () => {
    expect(ci(workflow, null)).toHaveLength(1);
    expect(ci(workflow, lock("f".repeat(40))).join("\n")).toContain("at a different commit");
    const key = `actions/checkout@${sha}`;
    expect(ci(workflow, lockfile(key, entry(key, sha, "v7.0.0"))).join("\n")).toContain(
      "its comment says v7.0.1",
    );
    const stale = lock(sha, "        - 'actions/setup-node@v7.2.0'\n");
    expect(ci(workflow, stale).join("\n")).toContain("no longer used");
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
});
