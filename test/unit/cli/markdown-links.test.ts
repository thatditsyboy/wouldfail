// Review m5 / FR-107: `--format markdown` in Action context links to the PR head from the event
// payload, never to a merge commit, and gives no links when the head SHA cannot be read.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliIo } from "../../../src/cli/io.ts";
import { linkSha } from "../../../src/cli/run.ts";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { buildReport } from "../../../src/report/index.ts";
import { SCENARIOS } from "../../harness/scenarios.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const report = (): ReportV1 => buildReport((SCENARIOS["fail"] as () => never)()).report;

function io(env: Record<string, string>, event?: unknown): CliIo {
  const dir = mkdtempSync(join(tmpdir(), "wf-links-"));
  dirs.push(dir);
  const path = join(dir, "event.json");
  if (event !== undefined) {
    writeFileSync(path, JSON.stringify(event));
  }
  return {
    stdout: () => {},
    stderr: () => {},
    cwd: dir,
    env: { ...env, GITHUB_EVENT_PATH: path },
    fs: nodeTreeFs,
  };
}

describe("linkSha (review m5)", () => {
  const head = "e".repeat(40);

  it("a pull request links to the head SHA from the event payload", () => {
    const pr = { pull_request: { head: { sha: head } } };
    expect(linkSha(report(), io({ GITHUB_EVENT_NAME: "pull_request" }, pr))).toBe(head);
    expect(linkSha(report(), io({ GITHUB_EVENT_NAME: "pull_request_target" }, pr))).toBe(head);
  });

  it("no readable head SHA on a pull request means no links", () => {
    expect(linkSha(report(), io({ GITHUB_EVENT_NAME: "pull_request" }))).toBeNull();
    const bad = { pull_request: { head: { sha: "../x" } } };
    expect(linkSha(report(), io({ GITHUB_EVENT_NAME: "pull_request" }, bad))).toBeNull();
  });

  it("other events link to the checked-out commit", () => {
    const r = report();
    expect(linkSha(r, io({ GITHUB_EVENT_NAME: "push" }))).toBe(r.run.range.head);
  });
});
