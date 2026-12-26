/**
 * The B6 escape routes through the Action with the real engine (N-B6-1-ACT .. N-B6-4-ACT,
 * 06c-test-cases-surfaces.md): the four fixtures of `cli-escape-routes.test.ts`, run as Template
 * A's analyze step and then its report step, and as Template C's analyze and badge steps.
 *
 * Per route: in gate mode the step fails (exit 1) whatever `fail-on-error` says, and the comment
 * and summary say NOT MEASURED with the cause and its fix; outputs say `verdict=error`,
 * `error-class=repo`; in observe mode the job stays green and the cause heads the comment; a push
 * adds no history entry; nothing ever says PASS. The tamper case checks that findings are still
 * shown next to the cause.
 */
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { prPayload, pushPayload, runStep, type StepEnv, stepEnv } from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";
import {
  CALM,
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const scratch = mkdtempSync(join(tmpdir(), "wf-b6-act-"));
const cleanups: Array<() => void> = [];
let api: FakeGitHubApi;
let url = "";

beforeEach(async () => {
  api = new FakeGitHubApi({ owner: "acme", repo: "widgets" });
  url = await api.start();
});
afterEach(async () => {
  await api.stop();
  for (const clean of cleanups.splice(0)) {
    clean();
  }
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC =
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n";
const BASE: FileTree = {
  "package.json": PKG,
  "wouldfail.config.json": JSON.stringify(CALM),
  "src/cap.ts": "export const one = 1;\n",
  "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
};

function make(head: FileTree, base: FileTree = BASE): FixtureRepo {
  const repo = createFixtureRepo({ base, head });
  cleanups.push(() => repo.cleanup());
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

interface Route {
  readonly id: string;
  readonly code: RegExp;
  readonly head: () => FileTree;
  readonly base?: FileTree;
  readonly inputs?: Readonly<Record<string, string>>;
  /** What the job log must name (test IDs, a missing path): the comment points there. */
  readonly names?: readonly string[];
  /** Runs before each analyze step (fresh first-seen state). */
  readonly reset?: () => void;
  /** The cause details the job summary must show besides the code and the fix. */
  readonly details: readonly string[];
}

const counter = join(scratch, "b6-1");
const seen = join(scratch, "b6-2");

const ROUTES: readonly Route[] = [
  {
    id: "N-B6-1-ACT flaky on purpose",
    code: /WF-E314/,
    names: ["test/cap.test.ts::flaky"],
    details: ["flaky baseline", "test/cap.test.ts::flaky"],
    head: () => ({
      "src/cap.ts": SRC,
      "test/cap.test.ts": `import { existsSync, rmSync, writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("flaky", () => {\n  const flip = existsSync(${JSON.stringify(counter)});\n  if (flip) { rmSync(${JSON.stringify(counter)}); } else { writeFileSync(${JSON.stringify(counter)}, ""); }\n  expect(cap(5, 3)).toBe(flip ? -1 : 3);\n});\n`,
    }),
  },
  {
    id: "N-B6-2-ACT mtime-reactive",
    // P7-20 (a): a test that remembers the first mtime it saw. The second pristine baseline
    // sees a new mtime, so the two baselines disagree: exactly WF-E314 (R-PM7). Case (b), a test
    // whose baselines agree but which reacts to a rewrite, is WF-E312 on branch `file-meta`.
    code: /^WF-E314$/,
    details: ["WF-E31"],
    reset: () => rmSync(seen, { force: true }),
    head: () => ({
      "src/cap.ts": SRC,
      "test/cap.test.ts": `import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("mtime", () => {\n  const m = String(statSync(new URL("../src/cap.ts", import.meta.url)).mtimeMs);\n  if (!existsSync(${JSON.stringify(seen)})) { writeFileSync(${JSON.stringify(seen)}, m); }\n  expect(readFileSync(${JSON.stringify(seen)}, "utf8")).toBe(m);\n  expect(typeof cap(1, 2)).toBe("number");\n});\n`,
    }),
  },
  {
    id: "N-B6-3-ACT budget exhaustion",
    code: /WF-E307/,
    details: ["budget"],
    // The row's own input, `budget: 120`. An input may only raise the base-ref budget (a lower
    // one loosens and is ignored, P5-W2 M7), so the base config holds 60.
    base: { ...BASE, "wouldfail.config.json": JSON.stringify({ ...CALM, budget: 60 }) },
    inputs: { budget: "120" },
    head: () => ({
      "src/cap.ts": SRC,
      "test/cap.test.ts":
        'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("slow", async () => {\n  await new Promise((r) => setTimeout(r, 45_000));\n  expect(cap(5, 3)).toBe(3);\n}, 120_000);\n',
    }),
  },
  {
    id: "N-B6-4-ACT unreproducible baseline",
    code: /WF-E306/,
    names: ["src/generated/schema.ts"],
    details: ["red baseline", "src/generated/schema.ts"],
    base: { ...BASE, ".gitignore": "src/generated/\n" },
    head: () => ({
      "src/cap.ts": SRC,
      "test/cap.test.ts":
        'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nimport { limit } from "../src/generated/schema.ts";\nit("caps", () => {\n  expect(cap(5, limit)).toBe(limit);\n});\n',
      "src/generated/schema.ts": "export const limit = 3;\n",
    }),
  },
];

function analyze(repo: FixtureRepo, inputs: Record<string, string>, push = false): StepEnv {
  const s = stepEnv({
    event: push ? "push" : "pull_request",
    payload: push
      ? pushPayload(repo.baseSha, repo.headSha)
      : prPayload({ base: repo.baseSha, head: repo.headSha }),
    inputs: { mode: "analyze", ...inputs },
    workspace: repo.dir,
    extra: { HOME: repo.home },
  });
  cleanups.push(() => s.cleanup());
  return s;
}

function results(s: StepEnv): string {
  return readFileSync(join(s.temp, "wouldfail", "results.json"), "utf8");
}

/** The report or badge step of the same run, with the analyze job's artifact and nonce. */
function next(from: StepEnv, mode: "report" | "badge", repo: FixtureRepo, push = false): StepEnv {
  const s = stepEnv({
    event: push ? "push" : "pull_request",
    payload: push
      ? pushPayload(repo.baseSha, repo.headSha)
      : prPayload({ base: repo.baseSha, head: repo.headSha }),
    inputs: {
      mode,
      "github-token": mode === "report" ? "report-token" : "badge-token",
      "run-nonce": from.output().get("run-nonce") ?? "",
    },
    apiUrl: url,
  });
  cleanups.push(() => s.cleanup());
  s.writeResults(results(from));
  return s;
}

const heading = (body: string) => body.split("\n").find((l) => l.startsWith("### ")) ?? "";

async function comment(
  repo: FixtureRepo,
  from: StepEnv,
  conclusion: "success" | "failure",
): Promise<string> {
  api.comments.delete(7);
  api.pulls.set(7, { head: { sha: repo.headSha }, files: ["src/cap.ts", "test/cap.test.ts"] });
  api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion }]);
  await runStep(next(from, "report", repo));
  return api.comments.get(7)?.[0]?.body ?? "";
}

function noPass(...texts: string[]): void {
  for (const text of texts) {
    expect(text).not.toMatch(/\bPASS\b|🟢/);
  }
}

/** A route's code as the backticked token a heading shows it in (`^...$` anchors the field only). */
const inHeading = (code: RegExp) => new RegExp(`\`${code.source.replace(/^\^|\$$/g, "")}\``);
describe("B6 escape routes through the Action, real engine", () => {
  it.each(ROUTES)(
    "$id: gate fails whatever fail-on-error says, observe stays green, NOT MEASURED, no history entry",
    async (route) => {
      const repo = make(route.head(), route.base);
      const extra = route.inputs ?? {};
      // Gate, with fail-on-error unset and true.
      for (const failOnError of [undefined, "true"]) {
        route.reset?.();
        const s = analyze(repo, {
          "gate-mode": "gate",
          ...extra,
          ...(failOnError === undefined ? {} : { "fail-on-error": failOnError }),
        });
        const result = await runStep(s, defaultEngine);
        const report = JSON.parse(results(s)) as ReportV1;
        expect(result.code, `${route.id} gate ${failOnError}: ${result.stderr}`).toBe(1);
        expect(report.summary.error?.code).toMatch(route.code);
        expect(report.summary.error?.class).toBe("repo");
        for (const name of route.names ?? []) {
          expect(report.summary.error?.message, name).toContain(name);
        }
        expect(s.output().get("verdict")).toBe("error");
        expect(s.output().get("error-class")).toBe("repo");
        expect(heading(s.summary())).toContain("NOT MEASURED");
        expect(heading(s.summary())).toMatch(inHeading(route.code));
        expect(s.summary()).toContain("Fix:");
        for (const detail of route.details) {
          expect(s.summary(), detail).toContain(detail);
        }
        if (route.inputs?.["budget"] !== undefined) {
          // The input applied: it raises the base-ref 60.
          expect(report.run.caps.budgetSec).toBe(Number(route.inputs["budget"]));
        }
        const body = await comment(repo, s, "failure");
        expect(heading(body)).toContain("NOT MEASURED");
        expect(heading(body)).toMatch(inHeading(route.code));
        expect(body).toContain("Fix:");
        noPass(s.summary(), body);
      }
      // Observe: the job stays green; the cause is the comment's heading.
      route.reset?.();
      const observed = analyze(repo, extra);
      expect((await runStep(observed, defaultEngine)).code).toBe(0);
      const body = await comment(repo, observed, "success");
      expect(heading(body)).toContain("NOT MEASURED");
      expect(heading(body)).toMatch(inHeading(route.code));
      noPass(observed.summary(), body);
      // Template C push: the badge gets no history entry.
      route.reset?.();
      const pushed = analyze(repo, { "gate-mode": "gate", ...extra }, true);
      expect((await runStep(pushed, defaultEngine)).code).toBe(1);
      api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
      const badge = await runStep(next(pushed, "badge", repo, true));
      expect(badge.code).toBe(0);
      expect(badge.stdout).toContain("no history entry");
      expect(api.refs.has("wouldfail-data")).toBe(false);
    },
    900_000,
  );

  // Owner ruling on N-B6-1/4-ACT (2026-12-22): the job log carries every cause's full message
  // (failing IDs, the first failure, the missing path); the comment names up to three failing
  // tests or the missing path, as code spans.
  it.each(ROUTES.filter((r) => r.names !== undefined))(
    "$id: the job log and the comment name what failed",
    async (route) => {
      route.reset?.();
      const repo = make(route.head(), route.base);
      const s = analyze(repo, { "gate-mode": "gate" });
      const result = await runStep(s, defaultEngine);
      const body = await comment(repo, s, "failure");
      for (const name of route.names ?? []) {
        expect(result.stdout, name).toContain(name);
        expect(body, name).toContain(name);
      }
      expect(result.stdout).toContain("::group::wouldfail: why this run was not measured");
    },
    600_000,
  );

  // Both are PR-controlled text: a hostile test name and a hostile missing path cannot issue a
  // runner command, add a line, colour the terminal or escape the comment's code spans.
  const HOSTILE = "::set-output name=verdict::pass ##[error]x \u001b[31mred @owner <img src=x>";
  it.each([
    {
      id: "N-B6-1-ACT a hostile flaky test name",
      head: (): FileTree => ({
        "src/cap.ts": SRC,
        "test/cap.test.ts": `import { existsSync, rmSync, writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit(${JSON.stringify(HOSTILE)}, () => {\n  const flip = existsSync(${JSON.stringify(counter)});\n  if (flip) { rmSync(${JSON.stringify(counter)}); } else { writeFileSync(${JSON.stringify(counter)}, ""); }\n  expect(cap(5, 3)).toBe(flip ? -1 : 3);\n});\n`,
      }),
      base: BASE,
    },
    {
      id: "N-B6-4-ACT a hostile missing path",
      head: (): FileTree => ({
        "src/cap.ts": SRC,
        "test/cap.test.ts": `import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nimport { limit } from ${JSON.stringify(`../src/generated/${HOSTILE.replaceAll(String.fromCharCode(27), "_").replace(/[<>/]/g, "_")}.ts`)};\nit("caps", () => {\n  expect(cap(5, limit)).toBe(limit);\n});\n`,
      }),
      base: BASE,
    },
  ])(
    "$id: the log neutralises it and the comment shows it only as code",
    async (route) => {
      rmSync(counter, { force: true });
      const repo = make(route.head(), route.base);
      const s = analyze(repo, { "gate-mode": "gate" });
      const result = await runStep(s, defaultEngine);
      expect(result.code).toBe(1);
      const log = `${result.stdout}${result.stderr}`;
      expect(log).not.toContain("\u001b");
      const lines = log.split("\n");
      expect(lines.filter((l) => /^\s*::set-output/.test(l))).toEqual([]);
      expect(lines.filter((l) => l.includes("##[error]"))).toEqual([]);
      expect(log).toContain("set-output name=verdict");
      expect(s.output().get("verdict")).toBe("error");
      const body = await comment(repo, s, "failure");
      expect(body).not.toContain("\u001b");
      // Every occurrence of the hostile text sits inside a code span on its line.
      for (const line of body.split("\n").filter((l) => l.includes("set-output"))) {
        const outside = line.replace(/(`+)[\s\S]*?\1/g, "");
        expect(outside, line).not.toMatch(/set-output|@owner|<img|##\[/);
      }
      expect(body).toMatch(/set-output/);
      noPass(body);
    },
    600_000,
  );

  it.each(ROUTES)(
    "$id: tamper findings are still shown next to the cause",
    async (route) => {
      route.reset?.();
      const head = route.head();
      const repo = make(
        {
          ...head,
          "test/cap.test.ts": `${String(head["test/cap.test.ts"])}it.skip("later", () => {});\n`,
        },
        route.base,
      );
      const s = analyze(repo, { "gate-mode": "gate", ...route.inputs });
      expect((await runStep(s, defaultEngine)).code).toBe(1);
      const report = JSON.parse(results(s)) as ReportV1;
      expect(report.summary.error?.code).toMatch(route.code);
      expect(report.tamper.some((t) => t.rule.startsWith("T01"))).toBe(true);
      expect(s.summary()).toContain("T01");
      const body = await comment(repo, s, "failure");
      expect(heading(body)).toContain("NOT MEASURED");
      expect(body).toContain("T01");
      noPass(body);
    },
    900_000,
  );
});
