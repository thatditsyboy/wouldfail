// End to end: the real preamble + a real esbuild bundle, run as a separate Node process. The bundle
// is built into a temp dir with the release build options, so the test never touches dist/.
// Set WOULDFAIL_OLD_NODE_BINS to a list of old `node` binaries (path-delimiter separated) to also
// run the floor refusal against real Node 20 / 22.17 processes; CI does this in its preamble job.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions, CLI_ENTRIES } from "../../scripts/build.mjs";
import { FR103 } from "../harness/diagnostics.ts";
import { expectNoRunner } from "../harness/doctor.ts";
import { createFixtureRepo } from "../harness/fixture-repo.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
  version: string;
};
let root = "";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "wf-bin-"));
  mkdirSync(join(root, "bin"));
  copyFileSync(join(repoRoot, "bin", "wouldfail.cjs"), join(root, "bin", "wouldfail.cjs"));
  await build(
    bundleOptions({ entryPoints: { ...CLI_ENTRIES }, outdir: join(root, "dist"), version }),
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function wouldfail(args: string[], node = process.execPath, cwd?: string, env?: NodeJS.ProcessEnv) {
  const result = spawnSync(node, [join(root, "bin", "wouldfail.cjs"), ...args], {
    encoding: "utf8",
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("bin/wouldfail.cjs with the bundled CLI", () => {
  it("TC-CLI-002: --version prints the version and exits 0", () => {
    expect(wouldfail(["--version"])).toEqual({ status: 0, stdout: `${version}\n`, stderr: "" });
  });

  it("--help exits 0", () => {
    const result = wouldfail(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage:");
  });

  it("TC-CLI-003: an unknown flag exits 2 with the FR-103 shape and no stack trace", () => {
    const result = wouldfail(["--nope"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).not.toMatch(/^\s+at /m);
  });
});

describe("hook mode on a supported Node", () => {
  // D10, 03 A2: a hook never exits non-zero. Empty stdin is unreadable input: allow.
  it.each([
    [["hook", "claude"], "systemMessage"],
    [["hook", "claude", "--nope"], "systemMessage"],
    [["--fail-below", "abc", "hook", "claude"], "systemMessage"],
    [["hook", "codex", "--nope"], ""],
    [["--debug", "hook"], ""],
    [["hook", "claude", "a", "b"], "systemMessage"],
  ])("%j exits 0 and allows the stop", (args, key) => {
    const result = wouldfail([...args]);
    expect(result.status).toBe(0);
    if (key === "") {
      expect(result.stdout).toBe("");
    } else {
      expect(Object.keys(JSON.parse(result.stdout))).toEqual([key]);
    }
  });
});

const oldNodes = (process.env["WOULDFAIL_OLD_NODE_BINS"] ?? "").split(delimiter).filter(Boolean);

describe.runIf(oldNodes.length > 0)("real Node below the floor", () => {
  it.each(oldNodes)("%s is refused with WF-E304 and exit 3", (node) => {
    const result = wouldfail(["--version"], node);
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain("WF-E304: Node >=22.18 required");
  });

  it.each(oldNodes)("%s in hook mode allows the stop and exits 0", (node) => {
    const result = wouldfail(["hook", "claude"], node);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toHaveProperty("systemMessage");
    const codex = wouldfail(["hook", "codex"], node);
    expect(codex.status).toBe(0);
    expect(codex.stdout).toBe("");
  });
});

describe("the bundled CLI in a real repository (TC-ERR-001, TC-ERR-005 via a real process)", () => {
  const repo = createFixtureRepo({
    base: { "src/a.ts": "export const a = 1;\n" },
    head: {
      "src/a.ts": "export const a = 2;\n",
      "src/b.ts": "export function b(x: number): boolean {\n  return x > 1;\n}\n",
      "vite.config.ts": "export const c = 1;\n",
    },
  });
  const env = { PATH: process.env["PATH"] ?? "", HOME: repo.home };
  afterAll(() => repo.cleanup());

  it("doctor lists the scope; with no runner it exits 3 (TC-DOC-002)", () => {
    const result = wouldfail(["doctor", "main...feature"], process.execPath, repo.dir, env);
    expectNoRunner({ code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr });
    expect(result.stdout).toMatch(/src\/a\.ts\s+1 changed line/);
    expect(result.stdout).toMatch(/vite\.config\.ts\s+excluded: config/);
  });

  it.each([
    [["nope...HEAD"], 3, "WF-E302"],
    [["main....HEAD"], 2, "WF-E202"],
    [["--budget", "9"], 2, "WF-E201"],
  ] as const)("%j exits %i with %s in the FR-103 shape", (args, status, code) => {
    const result = wouldfail([...args], process.execPath, repo.dir, env);
    expect(result.status).toBe(status);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain(`error ${code}: `);
  });

  it("TC-SCP-021: a run with no test runner installed is WF-E303, exit 3, never a pass", () => {
    const result = wouldfail(
      ["main...feature", "--format", "json"],
      process.execPath,
      repo.dir,
      env,
    );
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain("error WF-E303: ");
    const report = JSON.parse(result.stdout) as {
      summary: { verdict: string; error: { code: string } };
    };
    expect(report.summary.verdict).toBe("error");
    expect(report.summary.error.code).toBe("WF-E303");
  });

  it("review m5, m-F3: a release bundle has no test faults at all", () => {
    // The run code is in a lazily loaded chunk since the entry split (phase 6 §8), so read them all.
    const dist = join(root, "dist");
    const bundled = readdirSync(dist, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => readFileSync(join(dist, f), "utf8"))
      .join("\n");
    // Review m-F3: the release bundle carries the inert stand-in, so neither the switch, the
    // fault names nor the helper marker are in it.
    for (const name of [
      "WOULDFAIL_TEST_FAULT",
      "WOULDFAIL_TEST_HELPER_FAULT",
      "touch-user-tree",
      "mid-mutant",
      "helper-too-complex",
    ]) {
      expect(bundled.includes(name), name).toBe(false);
    }
  });

  it("outside a repository: exit 3, WF-E301", () => {
    const result = wouldfail([], process.execPath, root, env);
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain("WF-E301");
  });
});
