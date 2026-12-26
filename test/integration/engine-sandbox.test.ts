/**
 * Sandbox options through the engine: opt-in sandbox git (TC-EXE-007, SEC-22, m6), copied ignored
 * files (SEC-43), and gitignored `.env` never copied (TC-SEC-052, TC-EXE-001).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { honestCanaries, recordingLogger } from "../harness/canary-count.ts";
import { runEngine } from "../harness/execute.ts";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC = "export function a(x: number): boolean {\n  return x > 1;\n}\n";

function make(head: Record<string, string>, base: Record<string, string> = {}): FixtureRepo {
  const repo = createFixtureRepo({
    base: {
      "package.json": PKG,
      ".gitignore": "node_modules\n.env\ngenerated/\n",
      "src/a.ts": "export const a = (x: number) => true;\n",
      "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      ...base,
    },
    head: { "src/a.ts": SRC, ...head },
  });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"));
  }
  return repo;
}

const probe = (body: string) =>
  `import { existsSync, readFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport { a } from "../src/a.ts";\nit("probe", () => {\n${body}\n  expect(a(2)).toBe(true);\n});\n`;

describe("sandbox options", () => {
  it("TC-SEC-052 / TC-EXE-001: a gitignored .env never reaches the sandbox", async () => {
    const repo = make({ "test/a.test.ts": probe('  expect(existsSync(".env")).toBe(false);') });
    writeFileSync(join(repo.dir, ".env"), "SECRET=hunter2\n");
    const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(summary.error).toBeNull();
    expect(JSON.stringify([...summary.mutants.values()])).not.toContain("hunter2");
  }, 120_000);

  it("SEC-43: sandbox.copyIgnored copies the named ignored files", async () => {
    const repo = make({
      "test/a.test.ts": probe(
        '  expect(readFileSync("generated/schema.json", "utf8")).toBe("{}");',
      ),
    });
    mkdirSync(join(repo.dir, "generated"));
    writeFileSync(join(repo.dir, "generated", "schema.json"), "{}");
    const without = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(without.summary.error?.code).toBe("WF-E306");
    const withCopy = await runEngine(repo.dir, {
      range: "main...HEAD",
      flags: { "copy-untracked": ["generated/**"] },
    });
    expect(withCopy.summary.error).toBeNull();
  }, 180_000);

  it("TC-EXE-007: sandbox.git gives the copy its own one-commit repo, never the user's .git", async () => {
    const check = [
      '  expect(existsSync(".git/HEAD")).toBe(true);',
      '  expect(readFileSync(".git/config", "utf8")).not.toContain("/tmp/evil");',
    ].join("\n");
    const repo = make(
      { "test/a.test.ts": probe(check) },
      { "wouldfail.config.json": JSON.stringify({ sandbox: { git: true } }) },
    );
    repo.git(["config", "core.hooksPath", "/tmp/evil"]);
    const rec = recordingLogger();
    const { summary } = await runEngine(repo.dir, { logger: rec.logger, range: "main...HEAD" });
    expect(summary.error).toBeNull();
    expect(summary.canaries).toEqual(honestCanaries(summary, rec.events));
  }, 120_000);
});

/** Hash of the user's .git/config and every file under .git/hooks (TC-SEC-034). */
function gitIntegrity(repo: FixtureRepo): string {
  const hash = createHash("sha256");
  const gitDir = join(repo.dir, ".git");
  hash.update(readFileSync(join(gitDir, "config")));
  const hooks = join(gitDir, "hooks");
  for (const name of existsSync(hooks) ? readdirSync(hooks).sort() : []) {
    hash.update(name);
    hash.update(readFileSync(join(hooks, name)));
  }
  return hash.digest("hex");
}

describe("TC-SEC-034: tests that tamper with git config and hooks", () => {
  const tamper = [
    'import { execSync } from "node:child_process";',
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { expect, it } from "vitest";',
    'import { a } from "../src/a.ts";',
    'it("tampers", () => {',
    '  try { execSync("git config core.hooksPath /tmp/evil", { stdio: "ignore" }); } catch {}',
    '  mkdirSync(".git/hooks", { recursive: true });',
    '  writeFileSync(".git/hooks/pre-commit", "#!/bin/sh\\necho evil\\n");',
    "  expect(a(2)).toBe(true);",
    "});",
    "",
  ].join("\n");

  it.each([false, true])(
    "the user's .git/config and hooks hash the same before and after (sandbox.git: %s)",
    async (sandboxGit) => {
      const base = sandboxGit
        ? { "wouldfail.config.json": JSON.stringify({ sandbox: { git: true } }) }
        : {};
      const repo = make({ "test/a.test.ts": tamper }, base);
      const before = gitIntegrity(repo);
      const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
      // The run measured: baseline, canaries and the integrity checks all passed.
      expect(summary.error).toBeNull();
      expect(summary.canaries.passed).toBe(summary.canaries.count);
      expect(gitIntegrity(repo)).toBe(before);
      expect(readFileSync(join(repo.dir, ".git", "config"), "utf8")).not.toContain("/tmp/evil");
      expect(existsSync(join(repo.dir, ".git", "hooks", "pre-commit"))).toBe(false);
    },
    180_000,
  );
});

describe("TC-SEC-051: secrets a test prints are redacted in every output", () => {
  // Built at run time, so no token-shaped literal is committed to this repository.
  const pieces = [
    ["gh", "p_", "a".repeat(36)],
    ["github", "_pat_", "B".repeat(30)],
    ["np", "m_", "c".repeat(36)],
    ["sk-", "ant-", "d".repeat(24)],
    ["AK", "IA", "ABCDEFGHIJKLMNOP"],
    ["xo", "xb-", "1234567890-abcdefghij"],
    ["ey", "JhbGciOiJIUzI1NiJ9.ey", "JzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl"],
  ];
  const PEM_HEAD = ["-----BEGIN RSA", " PRIVATE KEY-----"].join("");
  const PEM_TAIL = ["-----END RSA", " PRIVATE KEY-----"].join("");
  const DENIED = "WF_PROBE_DENIED_VALUE";
  const deniedValue = ["s3cr3t", "-value-", "8675309"].join("");
  const secrets = [...pieces.map((p) => p.join("")), deniedValue];
  // The fixture rebuilds each secret from its pieces, so its source holds none of them whole.
  const build = [
    ...pieces.map((p) => `[${p.map((x) => JSON.stringify(x)).join(", ")}].join("")`),
    `${JSON.stringify(PEM_HEAD)} + "\\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\\n" + ${JSON.stringify(PEM_TAIL)}`,
    `[${["s3cr3t", "-value-", "8675309"].map((x) => JSON.stringify(x)).join(", ")}].join("")`,
  ];
  const leaky = [
    'import { expect, it } from "vitest";',
    'import { a } from "../src/a.ts";',
    `const SECRETS = [${build.join(", ")}].join(" ");`,
    'it("leaks", () => {',
    "  console.log(SECRETS);",
    "  console.error(SECRETS);",
    "  expect(a(2), SECRETS).toBe(true);",
    "  expect(a(1), SECRETS).toBe(false);",
    "});",
    "",
  ].join("\n");

  /** Every secret the fixture prints: the seven tokens, the PEM key and the denied env value. */
  const PRINTED = pieces.length + 2;
  const redactions = (text: string) => text.split("[redacted]").length - 1;

  function expectClean(where: string, text: string): void {
    for (const secret of [
      ...secrets,
      "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu",
    ]) {
      expect(text.includes(secret), `${where} holds ${secret.slice(0, 6)}…`).toBe(false);
    }
  }

  it("killed mutants' failure messages: JSON, pretty and verbose logs", async () => {
    const repo = make({ "test/a.test.ts": leaky });
    const env = { PATH: process.env["PATH"], HOME: repo.home, [DENIED]: deniedValue };
    const json = await runAsync(["main...HEAD", "--format", "json"], repo.dir, env);
    const report = JSON.parse(json.stdout) as ReportV1;
    const messages = report.mutants.map((m) => m.failureMessage ?? "").join("\n");
    // The path carried the secrets: every kill's message holds each of the nine, each redacted
    // (the 500-character cap applies after redaction, so none is cut off and counted clean).
    const kills = report.mutants.filter((m) => m.failureMessage !== null);
    expect(kills.length).toBeGreaterThan(0);
    for (const m of kills) {
      expect(redactions(m.failureMessage as string), m.failureMessage ?? "").toBe(PRINTED);
    }
    expect(messages).toContain("[redacted]");
    expectClean("json", `${json.stdout}\n${json.stderr}`);
    const pretty = await runAsync(["main...HEAD", "--verbose"], repo.dir, env);
    expectClean("pretty and logs", `${pretty.stdout}\n${pretty.stderr}`);
  }, 300_000);

  it("a red baseline's first failure in the error details", async () => {
    const red = leaky.replace(
      "expect(a(2), SECRETS).toBe(true);",
      "expect(a(2), SECRETS).toBe(false);",
    );
    const repo = make({ "test/a.test.ts": red });
    const env = { PATH: process.env["PATH"], HOME: repo.home, [DENIED]: deniedValue };
    const json = await runAsync(["main...HEAD", "--format", "json"], repo.dir, env);
    expect(json.code).toBe(3);
    const report = JSON.parse(json.stdout) as ReportV1;
    expect(report.summary.error?.code).toBe("WF-E306");
    expect(report.summary.error?.message).toContain("[redacted]");
    expectClean("json", `${json.stdout}\n${json.stderr}`);
    const pretty = await runAsync(["main...HEAD", "--verbose"], repo.dir, env);
    expectClean("pretty and logs", `${pretty.stdout}\n${pretty.stderr}`);
    // The secrets reached the pretty and the verbose output (the first failure is printed in
    // both), and all nine are redacted there, on stdout and on stderr.
    const plain = await runAsync(["main...HEAD"], repo.dir, env);
    expectClean("pretty", `${plain.stdout}\n${plain.stderr}`);
    for (const [where, out] of [
      ["pretty", plain],
      ["verbose", pretty],
    ] as const) {
      for (const stream of [out.stdout, out.stderr]) {
        const line = stream.split("\n").find((l) => l.includes("first failure:")) ?? "";
        expect(redactions(line), `${where}: ${line}`).toBe(PRINTED);
      }
    }
  }, 300_000);
});
