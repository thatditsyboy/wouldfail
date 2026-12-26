/**
 * PS-27: the R-WD8 backstop on a run that ended in an error before anything was planned. An
 * ordinary edit to pkg/calc.py, nothing moved:
 * - no usable Python for the tests (WF-E305 or WF-E304): the error, and no T08.unmeasurable on the
 *   edited file, as on a tree without the backstop;
 * - an interpreter the change supplies (WF-E323): the refusal and its own findings stay, and the
 *   backstop adds no line refusal.
 * The backstop's own rule (no plan and no error still refuses) is pinned in backstop.test.ts.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import {
  CALC,
  CALM_BASE,
  PYTHON,
  pyFixture,
  requirePython,
  SKIP_PY,
  wf,
} from "../harness/py-project.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const backstopOn = (report: { tamper: ReadonlyArray<{ rule: string; file: string }> } | null) =>
  (report?.tamper ?? []).filter((t) => t.rule === "T08.unmeasurable" && t.file === "pkg/calc.py");

describe.skipIf(SKIP_PY)("PS-27: no plan because the run already ended in an error", () => {
  beforeEach(requirePython);

  it("a Python without pytest (WF-E304/E305): the error, and no backstop refusal on the edited file", async () => {
    const r = pyFixture(repos, { "pkg/calc.py": CALC.replace("90", "91") }, CALM_BASE);
    const stub = join(r.home, "python-no-pytest");
    writeFileSync(stub, `#!/bin/sh\nexec ${JSON.stringify(PYTHON)} -I -S "$@"\n`, { mode: 0o755 });
    const run = await wf(r, "--python", stub);
    expect(run.code, run.stderr).toBe(3);
    expect(run.stderr).toMatch(/WF-E30[45]/);
    expect(backstopOn(run.report)).toEqual([]);
  }, 120_000);

  it("an interpreter the change supplies (WF-E323): its findings stay, no backstop refusal on the edited file", async () => {
    const r = pyFixture(
      repos,
      {
        "pkg/calc.py": CALC.replace("90", "91"),
        ".venv/bin/python": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 },
      },
      { ...CALM_BASE, ".gitignore": "__pycache__/\n" },
    );
    const run = await wf(r);
    expect(run.code, run.stderr).toBe(3);
    expect(run.stderr).toContain("WF-E323");
    expect(backstopOn(run.report)).toEqual([]);
    expect((run.report?.tamper ?? []).some((t) => t.rule.startsWith("T08"))).toBe(true);
  }, 120_000);
});
