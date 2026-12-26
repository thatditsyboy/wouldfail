/**
 * PR-3A-11 as amended by P4-D8 (a first timeout is re-run once at 2T, serially in worker 0 after
 * the pool, and is `timeout` only if both runs time out), P4-D7 (a re-run that passes is
 * `survived-after-timeout`; P4-D10: a contention kill it does not repeat is `survived-after-contention`) and
 * PR-3A-12 (a fully caught line runs its next valid candidate once, reported `escalated: true`),
 * on small vitest repos.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LogFields, Logger } from "../../src/core/log.ts";
import { runEngine } from "../harness/execute.ts";
import {
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";

const SELF_NODE_MODULES = join(
  dirname(dirname(dirname(fileURLToPath(import.meta.url)))),
  "node_modules",
);
const HAS_JEST = existsSync(
  join(dirname(dirname(fileURLToPath(import.meta.url))), ".deps", "jest@29.7.0"),
);

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const repo of repos) {
    repo.cleanup();
  }
  repos = [];
});

const PKG = JSON.stringify({
  name: "fx",
  private: true,
  type: "module",
  devDependencies: { vitest: "*" },
});

const JEST_PKG = JSON.stringify({ name: "fx", private: true, devDependencies: { jest: "*" } });

function make(base: FileTree, head: FileTree, runner: "vitest" | "jest" = "vitest"): FixtureRepo {
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  if (runner === "jest") {
    linkDeps(repo, "jest@29.7.0");
  } else if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(SELF_NODE_MODULES, join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

function recording(): { logger: Logger; events: LogFields[] } {
  const events: LogFields[] = [];
  const logger: Logger = {
    verbosity: "quiet",
    format: "text",
    event: (_name, fields) => {
      if (fields !== undefined) {
        events.push(fields);
      }
    },
    error: () => undefined,
    advisory: () => undefined,
    enabled: () => false,
  };
  return { logger, events };
}

describe("PR-3A-11 timeout confirmation (as amended by P4-D8)", () => {
  it("TC-SEC-041: an infinite loop is a timeout confirmed by one serial re-run at 2T", async () => {
    const config = JSON.stringify({ minTimeout: 1 });
    const repo = make(
      {
        "package.json": PKG,
        "wouldfail.config.json": config,
        "src/count.ts": "export const one = 1;\n",
        "test/count.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/count.ts":
          "export function countdown(n: number): number {\n  let k = 0;\n  while (n > 0) {\n    n = n - 1;\n    k = k + 1;\n  }\n  return k;\n}\n",
        "test/count.test.ts":
          'import { expect, it } from "vitest";\nimport { countdown } from "../src/count.ts";\nit("counts", () => {\n  expect(countdown(3)).toBe(3);\n  expect(countdown(0)).toBe(0);\n});\n',
      },
    );
    const { logger, events } = recording();
    const run = await runEngine(repo.dir, { range: "main...feature", logger });
    expect(run.summary.error).toBeNull();
    const loop = run.change.plan.mutants.find((m) => m.line === 4 && m.replacement.includes("+"));
    expect(loop, run.table.join("\n")).toBeDefined();
    const id = loop?.id ?? "";
    expect(run.summary.mutants.get(id)?.status).toBe("timeout");
    const first = events.find((e) => e["phase"] === "timeout" && e["mutant"] === id);
    const again = events.find((e) => e["phase"] === "confirm-timeout" && e["mutant"] === id);
    expect(first).toBeDefined();
    expect(again?.["rerun"]).toBe("timeout");
    // P4-D8: the re-run uses 2T.
    expect(again?.["timeoutMs"]).toBe(2 * Number(first?.["timeoutMs"]));
  }, 240_000);
});

/**
 * A load spike or a flaky failure, made deterministic: the test hashes the function it tests. The
 * first two texts it sees are the two baseline runs; every later new text (each mutant, each
 * canary) misbehaves on its first run only, so the serial re-run of the same text is clean.
 * `sleep` sleeps far past T; `flake` fails with a contention message, which M-08 re-runs.
 */
function spikeRepo(
  onFirst: "sleep" | "flake",
  asserts: readonly string[],
  runner: "vitest" | "jest" = "vitest",
) {
  const jest = runner === "jest";
  const state = mkdtempSync(join(realpathSync(tmpdir()), "wf-dx1-"));
  const seen = join(state, "seen");
  const slowed = join(state, "slowed");
  const misbehave =
    onFirst === "sleep"
      ? "      await new Promise((r) => setTimeout(r, 45_000));"
      : '      throw new Error("listen EADDRINUSE: address already in use :::3000");';
  const imports = jest
    ? [
        'const { createHash } = require("node:crypto");',
        'const { appendFileSync, existsSync, readFileSync } = require("node:fs");',
        'const { grade } = require("../src/grade.js");',
      ]
    : [
        'import { createHash } from "node:crypto";',
        'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
        'import { expect, it } from "vitest";',
        'import { grade } from "../src/grade.ts";',
      ];
  const test = [
    ...imports,
    `const SEEN = ${JSON.stringify(seen)};`,
    `const SLOWED = ${JSON.stringify(slowed)};`,
    'it("grades", async () => {',
    '  const key = createHash("sha256").update(String(grade)).digest("hex");',
    '  const known = existsSync(SEEN) ? readFileSync(SEEN, "utf8").split("\\n").filter(Boolean) : [];',
    "  if (!known.includes(key)) {",
    "    appendFileSync(SEEN, `${key}\\n`);",
    "    if (known.length >= 2) {",
    '      appendFileSync(SLOWED, "x\\n");',
    misbehave,
    "    }",
    "  }",
    ...asserts.map((a) => `  ${a}`),
    "}, 120_000);",
    "",
  ].join("\n");
  // T is at least 15 s, so a fast re-run fits even on a loaded machine, and at most about
  // 30 s (startup is clamped), so the 45 s first run always goes past it.
  const config = JSON.stringify({ minTimeout: 15 });
  const repo = jest
    ? make(
        {
          "package.json": JEST_PKG,
          "wouldfail.config.json": config,
          "src/grade.js": 'exports.grade = (_p) => "A";\n',
          "test/grade.test.js": 'test("x", () => {});\n',
        },
        {
          "src/grade.js":
            'function grade(points) {\n  if (points >= 90) {\n    return "A";\n  }\n  return "B";\n}\nmodule.exports = { grade };\n',
          "test/grade.test.js": test,
        },
        "jest",
      )
    : make(
        {
          "package.json": PKG,
          "wouldfail.config.json": config,
          "src/grade.ts": 'export const grade = (_p: number): string => "A";\n',
          "test/grade.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
        },
        {
          "src/grade.ts":
            'export function grade(points: number): string {\n  if (points >= 90) {\n    return "A";\n  }\n  return "B";\n}\n',
          "test/grade.test.ts": test,
        },
      );
  return { repo, slowed, cleanup: () => rmSync(state, { recursive: true, force: true }) };
}

const STRONG = [
  'expect(grade(95)).toBe("A");',
  'expect(grade(90)).toBe("A");',
  'expect(grade(50)).toBe("B");',
];
/** No `grade(90)`: the `>=` → `>` boundary mutant survives. */
const WEAK = ['expect(grade(95)).toBe("A");', 'expect(grade(50)).toBe("B");'];

describe("DX-1 no false kill under load", () => {
  it("an honest test slowed past T on one run is never a timeout: the serial 2T re-run decides", async () => {
    const spike = spikeRepo("sleep", STRONG);
    try {
      const { logger, events } = recording();
      const run = await runEngine(spike.repo.dir, { range: "main...feature", logger });
      expect(run.summary.error, run.table.join("\n")).toBeNull();
      // The spike happened, and it pushed first attempts past T.
      expect(readFileSync(spike.slowed, "utf8").length).toBeGreaterThan(0);
      const first = events.filter((e) => e["phase"] === "timeout");
      expect(first.length).toBeGreaterThan(0);
      // Every confirmation re-run finished inside 2T, and no mutant is a timeout kill.
      const again = events.filter((e) => e["phase"] === "confirm-timeout");
      expect(again.every((e) => e["rerun"] !== "timeout")).toBe(true);
      const statuses = [...run.summary.mutants.values()].map((m) => m.status);
      expect(statuses).not.toContain("timeout");
      // The re-runs still judged the mutants: the boundary ones are killed by assertion.
      expect(statuses).toContain("killed");
    } finally {
      spike.cleanup();
    }
  }, 400_000);

  it("P4-D7 / TC-EXE-024: a survivor slowed on its first run only is survived-after-timeout", async () => {
    const spike = spikeRepo("sleep", WEAK);
    try {
      const { logger, events } = recording();
      const run = await runEngine(spike.repo.dir, { range: "main...feature", logger });
      expect(run.summary.error, run.table.join("\n")).toBeNull();
      const boundary = run.change.plan.mutants.find(
        (m) => m.operator === "boundary" && m.line === 2,
      );
      const id = boundary?.id ?? "";
      expect(events.some((e) => e["phase"] === "timeout" && e["mutant"] === id)).toBe(true);
      expect(run.summary.mutants.get(id), run.table.join("\n")).toMatchObject({
        status: "survived",
        statusReason: "survived-after-timeout",
      });
      const statuses = [...run.summary.mutants.values()].map((m) => m.status);
      expect(statuses).not.toContain("timeout");
      expect(statuses).not.toContain("invalid");
    } finally {
      spike.cleanup();
    }
  }, 400_000);

  it("P4-D10 (vitest): faked contention on a survivor gains a re-run, never a dropped survivor", async () => {
    const spike = spikeRepo("flake", WEAK);
    try {
      const { logger, events } = recording();
      const run = await runEngine(spike.repo.dir, { range: "main...feature", logger });
      expect(run.summary.error, run.table.join("\n")).toBeNull();
      const boundary = run.change.plan.mutants.find(
        (m) => m.operator === "boundary" && m.line === 2,
      );
      const id = boundary?.id ?? "";
      const again = events.find((e) => e["phase"] === "confirm-kill" && e["mutant"] === id);
      expect(again?.["first"]).toBe("test-failed");
      expect(again?.["rerun"]).toBe("survived");
      // The tests passed with the mutant present: a survivor, counted against the score.
      expect(run.summary.mutants.get(id)).toMatchObject({
        status: "survived",
        statusReason: "survived-after-contention",
      });
      const statuses = [...run.summary.mutants.values()].map((m) => m.status);
      expect(statuses).not.toContain("invalid");
    } finally {
      spike.cleanup();
    }
  }, 400_000);

  it.skipIf(!HAS_JEST)(
    "P4-D10 (jest): faked contention on a survivor gains a re-run, never a dropped survivor",
    async () => {
      const spike = spikeRepo("flake", WEAK, "jest");
      try {
        const { logger, events } = recording();
        const run = await runEngine(spike.repo.dir, { range: "main...feature", logger });
        expect(run.summary.error, run.table.join("\n")).toBeNull();
        expect(run.summary.runners[0]?.runner).toBe("jest");
        const boundary = run.change.plan.mutants.find(
          (m) => m.operator === "boundary" && m.line === 2,
        );
        const id = boundary?.id ?? "";
        const again = events.find((e) => e["phase"] === "confirm-kill" && e["mutant"] === id);
        expect(again?.["first"]).toBe("test-failed");
        expect(again?.["rerun"]).toBe("survived");
        expect(run.summary.mutants.get(id)).toMatchObject({
          status: "survived",
          statusReason: "survived-after-contention",
        });
        const statuses = [...run.summary.mutants.values()].map((m) => m.status);
        expect(statuses).not.toContain("invalid");
      } finally {
        spike.cleanup();
      }
    },
    400_000,
  );
});

describe("PR-3A-12 / TC-EXE-050 escalation on fully caught lines", () => {
  it("runs the next candidate of a line whose selected mutants were all caught, once", async () => {
    const config = JSON.stringify({ maxMutantsPerLine: 1 });
    const repo = make(
      {
        "package.json": PKG,
        "wouldfail.config.json": config,
        "src/big.ts": "export const one = 1;\n",
        "test/big.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/big.ts":
          "export function big(a: number): boolean {\n  return a > 2;\n}\nexport function loose(a: number): boolean {\n  return a > 5;\n}\n",
        "test/big.test.ts":
          'import { expect, it } from "vitest";\nimport { big, loose } from "../src/big.ts";\nit("big", () => {\n  expect(big(3)).toBe(true);\n  expect(big(2)).toBe(false);\n  expect(big(1)).toBe(false);\n});\nit("loose", () => {\n  loose(9);\n});\n',
      },
    );
    const run = await runEngine(repo.dir, { range: "main...feature" });
    expect(run.summary.error).toBeNull();
    const plan = run.change.plan;
    const reserve = plan.reserve ?? [];
    const onLine = (line: number) => reserve.filter((m) => m.line === line);
    expect(onLine(2)).toHaveLength(1);
    // Line 2: its selected mutant is killed, so its reserve candidate ran as an escalation.
    const selected2 = plan.mutants.filter((m) => m.line === 2 && plan.dispatch.includes(m.id));
    expect(selected2.every((m) => run.summary.mutants.get(m.id)?.status === "killed")).toBe(true);
    const escalated = run.summary.mutants.get(onLine(2)[0]?.id ?? "");
    expect(escalated?.escalated).toBe(true);
    expect(["killed", "survived", "timeout"]).toContain(escalated?.status);
    // Line 5: its selected mutant survives (no assertion), so nothing escalates there.
    for (const m of onLine(5)) {
      expect(run.summary.mutants.has(m.id)).toBe(false);
    }
    // Dispatched mutants are never marked escalated.
    for (const id of plan.dispatch) {
      expect(run.summary.mutants.get(id)?.escalated).not.toBe(true);
    }
  }, 240_000);

  it("PE-14: a guard no test reaches with a visible effect is flagged through its last resort", async () => {
    // The shape of unjs/defu#111 line 10: the line has no other candidate.
    const head = [
      "export function size(items: unknown): number {",
      "  if (!Array.isArray(items)) {",
      "    return size([]);",
      "  }",
      "  return items.length * 2;",
      "}",
      "",
    ].join("\n");
    const repo = make(
      {
        "package.json": PKG,
        "src/size.ts": "export const one = 1;\n",
        "test/size.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/size.ts": head,
        "test/size.test.ts":
          'import { expect, it } from "vitest";\nimport { size } from "../src/size.ts";\nit("size", () => {\n  expect(size([1, 2])).toBe(4);\n});\n',
      },
    );
    const run = await runEngine(repo.dir, { range: "main...feature" });
    expect(run.summary.error).toBeNull();
    const plan = run.change.plan;
    expect(plan.mutants.filter((m) => m.line === 2)).toEqual([]);
    const last = (plan.reserve ?? []).filter((m) => m.line === 2);
    expect(last.map((m) => `${m.operator} ${m.original} -> ${m.replacement}`)).toEqual([
      "negate !Array.isArray(items) -> false",
    ]);
    const outcome = run.summary.mutants.get(last[0]?.id ?? "");
    expect(outcome?.escalated).toBe(true);
    expect(outcome?.status).toBe("survived");
  }, 240_000);

  it("never escalates past maxMutants", async () => {
    const config = JSON.stringify({ maxMutantsPerLine: 1, maxMutants: 1 });
    const repo = make(
      {
        "package.json": PKG,
        "wouldfail.config.json": config,
        "src/big.ts": "export const one = 1;\n",
        "test/big.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/big.ts": "export function big(a: number): boolean {\n  return a > 2;\n}\n",
        "test/big.test.ts":
          'import { expect, it } from "vitest";\nimport { big } from "../src/big.ts";\nit("big", () => {\n  expect(big(3)).toBe(true);\n  expect(big(2)).toBe(false);\n});\n',
      },
    );
    const run = await runEngine(repo.dir, { range: "main...feature" });
    expect(run.change.plan.reserve ?? []).toEqual([]);
    expect([...run.summary.mutants.values()].some((e) => e.escalated === true)).toBe(false);
  }, 240_000);
});
