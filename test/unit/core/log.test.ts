// Q4 structured logs (02 §3.3): levels, NDJSON, closed event list, env values never logged.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { advisoryOf, WouldfailError } from "../../../src/core/errors.ts";
import { createLogger, LOG_EVENTS, type Verbosity } from "../../../src/core/log.ts";
import type { ProcPort } from "../../../src/core/ports.ts";
import { createGit } from "../../../src/git/exec.ts";
import { expectNoRunner } from "../../harness/doctor.ts";
import { createFixtureRepo } from "../../harness/fixture-repo.ts";
import { runInProcess } from "../../harness/run-cli.ts";

const clock = { now: () => Date.UTC(2026, 11, 6), monotonic: () => 0 };

function capture(verbosity: Verbosity, format: "text" | "json" = "text") {
  let out = "";
  const logger = createLogger({
    verbosity,
    format,
    clock,
    write: (t) => {
      out += t;
    },
  });
  logger.event("cli.start", { command: "run" });
  logger.event("range.resolved", { kind: "worktree" });
  logger.advisory(advisoryOf("WF-W101", "hook.maxRounds clamped to 3"));
  logger.error(new WouldfailError("WF-E202", "invalid range"));
  return out;
}

describe("log levels", () => {
  it("quiet prints errors only; normal adds warnings; verbose adds phases; debug adds spawns", () => {
    expect(capture("quiet")).toMatch(/^wouldfail: error WF-E202/);
    expect(capture("quiet")).not.toContain("WF-W101");
    expect(capture("normal")).toContain("WF-W101");
    expect(capture("normal")).not.toContain("range.resolved");
    expect(capture("verbose")).toContain("range.resolved");
    expect(capture("verbose")).not.toContain("cli.start");
    expect(capture("debug")).toContain("cli.start");
  });

  it("--log-format json writes NDJSON {ts, level, event, ...} with documented event names", () => {
    const lines = capture("debug", "json")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l["event"])).toEqual([
      "cli.start",
      "range.resolved",
      "diagnostic",
      "diagnostic",
    ]);
    for (const line of lines) {
      expect(Object.keys(line).slice(0, 3)).toEqual(["ts", "level", "event"]);
      expect(Object.keys(LOG_EVENTS)).toContain(line["event"]);
      expect(line["ts"]).toBe("2026-12-06T00:00:00.000Z");
    }
    expect(lines[3]).toMatchObject({ level: "error", code: "WF-E202", hint: expect.any(String) });
  });

  it("docs/logging.md lists every event", () => {
    const docs = readFileSync(new URL("../../../docs/logging.md", import.meta.url), "utf8");
    for (const event of Object.keys(LOG_EVENTS)) {
      expect(docs).toContain(`\`${event}\``);
    }
  });
});

describe("SEC-45: env values are never logged", () => {
  it("a git spawn logs env names and wouldfail's own constants, never inherited values", () => {
    let out = "";
    const logger = createLogger({
      verbosity: "debug",
      format: "json",
      clock,
      write: (t) => {
        out += t;
      },
    });
    const proc: ProcPort = {
      run: () => ({
        status: 0,
        signal: null,
        stdout: Buffer.from("git version 2.54.0\n"),
        stderr: Buffer.alloc(0),
        spawnError: null,
        durationMs: 1,
      }),
    };
    const secret = "hunter2-very-secret-value";
    const git = createGit({
      cwd: "/repo",
      context: "cli",
      logger,
      proc,
      parentEnv: {
        PATH: "/bin",
        HOME: `/home/${secret}`,
        GITHUB_TOKEN: secret,
        AWS_SECRET_ACCESS_KEY: secret,
      },
    });
    git.run(["--version"]);
    expect(out).not.toContain(secret);
    const event = JSON.parse(out.trim()) as { env: string[] };
    expect(event.env).toContain("HOME");
    expect(event.env).not.toContain("GITHUB_TOKEN");
  });

  it("an end-to-end --debug run with secrets in the env prints no value", () => {
    const repo = createFixtureRepo({ base: { "a.ts": "a\n" }, head: { "a.ts": "b\n" } });
    try {
      const secret = "s3cr3t-token-value-123";
      const result = runInProcess(["doctor", "main...feature", "--debug"], repo.dir, {
        PATH: process.env["PATH"],
        HOME: repo.home,
        GITHUB_TOKEN: secret,
        NPM_TOKEN: secret,
        DATABASE_URL: `postgres://u:${secret}@h/db`,
      });
      expectNoRunner(result);
      expect(result.stderr).toContain("git.spawn");
      expect(`${result.stdout}${result.stderr}`).not.toContain(secret);
      // R13 / M-21: no absolute path of the repository in any output.
      expect(`${result.stdout}${result.stderr}`).not.toContain(repo.dir);
    } finally {
      repo.cleanup();
    }
  });
});
