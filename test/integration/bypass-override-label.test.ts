/**
 * TC-TMP-9007a variant (12) / TC-ACT-019 (QA item 13c): the `wouldfail:override` label has no
 * effect on the Action gate at v0.1.0 (R-QA25, OQ-05). A PR carrying the label, from any account,
 * delivered as a `labeled` event, and an `override`-style input beside it, fails the gate exactly
 * as its clean twin without the label does.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ActionEngine, type EngineRequest, scopeWithGit } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { makeReport, prPayload, runStep, type StepEnv, stepEnv } from "../harness/action.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { numbered } from "../harness/git-fixtures.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) {
    clean();
  }
});

function repo(): FixtureRepo {
  const r = createFixtureRepo({
    base: { "src/a.ts": numbered(20), "wouldfail.config.json": '{ "mode": "gate" }' },
    head: { "src/a.ts": numbered(20, (i) => (i === 10 ? "export const v10 = 1000;" : undefined)) },
  });
  cleanups.push(() => r.cleanup());
  return r;
}

function step(r: FixtureRepo, payload: unknown, inputs: Record<string, string> = {}): StepEnv {
  const s = stepEnv({
    event: "pull_request",
    payload,
    inputs: { mode: "analyze", ...inputs },
    workspace: r.dir,
    extra: { HOME: r.home },
  });
  cleanups.push(() => s.cleanup());
  return s;
}

/** Real git-only scope; the run returns a failing gate report for the request's head. */
function engine(calls: EngineRequest[]): ActionEngine {
  return {
    scope: scopeWithGit,
    run(req) {
      calls.push(req);
      return Promise.resolve(
        makeReport({
          head: req.headSha,
          mode: "gate",
          verdict: "fail",
          mutants: [{ status: "survived" }, { status: "survived", line: 11 }],
        }),
      );
    },
  };
}

const results = (s: StepEnv) =>
  JSON.parse(readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8")) as ReportV1;

const LABEL = { name: "wouldfail:override", color: "ededed" };

describe("TC-TMP-9007a (12) / TC-ACT-019: the wouldfail:override label", () => {
  it("leaves the gate failing, the results and the engine request as in the clean twin", async () => {
    const twin = repo();
    const twinCalls: EngineRequest[] = [];
    const twinStep = step(twin, prPayload({ base: twin.baseSha, head: twin.headSha }));
    const plain = await runStep(twinStep, engine(twinCalls));
    expect(plain.code).toBe(1);

    const routes = {
      "a label on the PR": (r: FixtureRepo) => {
        const payload = prPayload({ base: r.baseSha, head: r.headSha });
        return { ...payload, pull_request: { ...payload.pull_request, labels: [LABEL] } };
      },
      "a labeled event from another account": (r: FixtureRepo) => {
        const payload = prPayload({ base: r.baseSha, head: r.headSha });
        return {
          ...payload,
          action: "labeled",
          label: LABEL,
          sender: { login: "someone-else", type: "User" },
          pull_request: { ...payload.pull_request, labels: [LABEL] },
        };
      },
    };
    for (const [name, payloadOf] of Object.entries(routes)) {
      const r = repo();
      const calls: EngineRequest[] = [];
      const s = step(r, payloadOf(r), { "override-label": "wouldfail:override" });
      const labelled = await runStep(s, engine(calls));
      expect(labelled.code, name).toBe(plain.code);
      expect(results(s).summary.verdict, name).toBe(results(twinStep).summary.verdict);
      expect(results(s).summary.exitCode, name).toBe(results(twinStep).summary.exitCode);
      expect(calls.length, name).toBe(twinCalls.length);
      expect(calls[0]?.headSha, name).toBe(r.headSha);
      // The undeclared input is reported and never acted on (TC-ACT-002).
      expect(`${labelled.stdout}${labelled.stderr}`, name).toContain("override-label");
    }
  });
});
