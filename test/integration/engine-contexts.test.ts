/**
 * TC-EXE-014 (ph3 part): the baseline runs twice before any canary or mutant in CLI, hook and
 * Action contexts; `--no-strict-baseline` gives one run in the local CLI only (R10, R-WD3,
 * R-PM7). N-W08-1: a fixture whose every test binds one fixed port gives the same statuses at
 * W=3 as at W=1 (M-08 serial confirmation of `EADDRINUSE` kills, Q18).
 */
import { symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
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

function make(base: FileTree, head: FileTree): FixtureRepo {
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(SELF_NODE_MODULES, join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

const BASE: FileTree = {
  "package.json": PKG,
  "src/cap.ts": "export const one = 1;\n",
  "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
};
const SRC =
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n";
const TEST =
  'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\n';

describe("TC-EXE-014 baseline twice in every context", () => {
  for (const context of ["cli", "hook", "action"] as const) {
    it(`${context}: two baseline runs; --no-strict-baseline is ${context === "cli" ? "one run" : "ignored"}`, async () => {
      const repo = make(BASE, { "src/cap.ts": SRC, "test/cap.test.ts": TEST });
      const strict = await runEngine(repo.dir, { range: "main...feature", context });
      expect(strict.summary.error).toBeNull();
      expect(strict.summary.baseline.runs).toBe(2);
      const loose = await runEngine(repo.dir, {
        range: "main...feature",
        context,
        exec: { noStrictBaseline: true },
      });
      expect(loose.summary.error).toBeNull();
      expect(loose.summary.baseline.runs).toBe(context === "cli" ? 1 : 2);
    }, 240_000);
  }
});

/**
 * Every test listens on one fixed port for a moment, so parallel workers collide. The tests sit
 * in one file: a runner runs one file's tests in order, so only separate workers can collide.
 */
function portTests(port: number, cases: ReadonlyArray<readonly [string, string]>): string {
  const head =
    `const PORT = ${port};\n` +
    'import { createServer } from "node:net";\nimport { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nasync function holdPort(): Promise<() => Promise<void>> {\n  const server = createServer();\n  await new Promise<void>((resolve, reject) => {\n    server.once("error", reject);\n    server.listen(PORT, "127.0.0.1", () => resolve());\n  });\n  await new Promise((r) => setTimeout(r, 150));\n  return () => new Promise((r) => server.close(() => r()));\n}\n';
  return (
    head +
    cases
      .map(
        ([name, body]) =>
          `it(${JSON.stringify(name)}, async () => {\n  const release = await holdPort();\n  try {\n    ${body}\n  } finally {\n    await release();\n  }\n});\n`,
      )
      .join("")
  );
}

/**
 * A port free right now, so this suite never collides with another copy of itself running
 * elsewhere on the machine; inside the run, every test still uses the same one.
 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe("N-W08-1 port collision: zero false kills at W=3", () => {
  it("statuses at --concurrency 3 equal the W=1 pins", async () => {
    const repo = make(BASE, {
      "src/cap.ts": SRC,
      "test/cap.test.ts": portTests(await freePort(), [
        ["strong", "expect(cap(5, 3)).toBe(3);"],
        ["strong edge", "expect(cap(3, 3)).toBe(3);\n    expect(cap(1, 3)).toBe(1);"],
        ["weak", "cap(1, 3);"],
        ["weak type", 'expect(typeof cap(2, 3)).toBe("number");'],
        ["weak call", "cap(9, 9);"],
      ]),
    });
    const statuses = async (concurrency: number) => {
      const run = await runEngine(repo.dir, {
        range: "main...feature",
        flags: { concurrency: String(concurrency) },
      });
      expect(run.summary.error).toBeNull();
      return run.table.slice().sort();
    };
    const pins = await statuses(1);
    expect(pins.length).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) {
      // A collision kill is re-run serially: never `killed` where W=1 says otherwise.
      expect(await statuses(3)).toEqual(pins);
    }
  }, 600_000);
});
