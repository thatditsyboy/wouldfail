/**
 * The hook's command line and stdin: hook mode by token (PLAN §3.6.8), no policy from argv
 * (M7, TC-RNG-038), unknown flags (TC-HK-011), and SEC-57 input validation (TC-HK-026/027,
 * TC-SEC-063), plus equivalence claims (03 §2.6, R-AG3).
 */
import { describe, expect, it } from "vitest";
import { allFlags } from "../../../src/cli/flags.ts";
import {
  isHookArgv,
  OTHER_BOOLEAN_FLAGS,
  OTHER_STRING_FLAGS,
  parseHookArgv,
} from "../../../src/hook/argv.ts";
import { MAX_INPUT_BYTES, parseClaims, parseHookInput } from "../../../src/hook/input.ts";

describe("hook argv", () => {
  it("is hook mode whenever the token hook appears, before any parsing", () => {
    expect(isHookArgv(["hook", "claude"])).toBe(true);
    expect(isHookArgv(["--fail-below", "abc", "hook", "claude"])).toBe(true);
    expect(isHookArgv(["--debug", "run", "hook"])).toBe(true);
    expect(isHookArgv(["run", "hooks"])).toBe(false);
    expect(isHookArgv(["doctor", "--context", "hook"])).toBe(false);
    expect(isHookArgv(["--context", "hook", "hook", "codex"])).toBe(true);
  });

  it("reads the harness after hook and drops every policy input with a notice each", () => {
    const parsed = parseHookArgv([
      "--config",
      "x.json",
      "--fail-below",
      "0",
      "hook",
      "claude",
      "main...HEAD",
      "--mode",
      "observe",
      "--exclude",
      "**",
      "--policy-from",
      "HEAD",
    ]);
    expect(parsed.harness).toBe("claude");
    expect(parsed.unknown).toEqual([]);
    expect(parsed.dropped).toEqual([
      "--config",
      "--fail-below",
      'range or argument "main...HEAD"',
      "--mode",
      "--exclude",
      "--policy-from",
    ]);
  });

  it("a bad value for a known flag is dropped, never a usage error", () => {
    const parsed = parseHookArgv(["--fail-below", "abc", "hook", "codex"]);
    expect(parsed).toMatchObject({ harness: "codex", unknown: [], dropped: ["--fail-below"] });
  });

  it("honours logging flags and reports unknown flags", () => {
    const parsed = parseHookArgv(["hook", "codex", "--debug", "--log-format", "json", "--nope"]);
    expect(parsed).toMatchObject({ verbosity: "debug", logFormat: "json", unknown: ["--nope"] });
    expect(parseHookArgv(["-q", "hook", "claude"]).verbosity).toBe("quiet");
    expect(parseHookArgv(["hook", "claude", "--log-format=json"]).logFormat).toBe("json");
  });

  it("a missing or unsupported harness is null", () => {
    expect(parseHookArgv(["hook"]).harness).toBeNull();
    expect(parseHookArgv(["hook", "--debug"]).harness).toBeNull();
    expect(parseHookArgv(["hook", "cursor"])).toMatchObject({
      harness: null,
      rawHarness: "cursor",
    });
  });

  it("knows exactly the CLI's flags (kept in step with cli/flags.ts)", () => {
    const cli = allFlags().map((f) => `${f.name}:${f.type}`);
    const other = [
      ...OTHER_STRING_FLAGS.map((n) => `${n}:string`),
      ...OTHER_BOOLEAN_FLAGS.map((n) => `${n}:boolean`),
    ];
    for (const flag of other) {
      expect(cli).toContain(flag);
    }
    for (const flag of allFlags()) {
      expect(parseHookArgv(["hook", "claude", `--${flag.name}`]).unknown).toEqual([]);
    }
  });
});

const dir = (path: string) => path === "/repo";
const payload = (record: unknown) => Buffer.from(JSON.stringify(record));

describe("hook stdin (SEC-57)", () => {
  it("accepts a Claude Stop payload and keys the session", () => {
    const parsed = parseHookInput(
      payload({
        session_id: "abc-123",
        cwd: "/repo",
        hook_event_name: "Stop",
        stop_hook_active: true,
        permission_mode: "default",
        last_assistant_message: "done",
        background_tasks: [{ id: 1 }],
        transcript_path: "/etc/passwd",
      }),
      "claude",
      dir,
    );
    expect(parsed).toEqual({
      ok: true,
      input: {
        cwd: "/repo",
        sessionKey: "claude:abc-123",
        event: "Stop",
        stopHookActive: true,
        permissionMode: "default",
        lastAssistantMessage: "done",
        backgroundTasks: 1,
      },
    });
  });

  it.each([
    ["shell text", "/; rm -rf ~"],
    ["relative", "../../"],
    ["missing", "/nope"],
    ["not a string", 5],
    ["NUL", "/repo\u0000x"],
  ])("refuses a bad cwd (%s)", (_name, cwd) => {
    expect(parseHookInput(payload({ cwd, session_id: "a" }), "codex", dir)).toEqual({
      ok: false,
      problem: "bad-cwd",
    });
  });

  it("an unsafe session id becomes anon", () => {
    const parsed = parseHookInput(payload({ cwd: "/repo", session_id: "../../etc" }), "codex", dir);
    expect(parsed.ok && parsed.input.sessionKey).toBe("codex:anon");
  });

  it("refuses oversized and malformed input", () => {
    expect(parseHookInput(Buffer.alloc(MAX_INPUT_BYTES + 1, 0x20), "claude", dir)).toEqual({
      ok: false,
      problem: "too-large",
    });
    for (const text of ["{", "[]", "null", "\u0000", '"x"']) {
      expect(parseHookInput(Buffer.from(text), "claude", dir)).toEqual({
        ok: false,
        problem: "malformed",
      });
    }
  });
});

describe("equivalence claims (03 §2.6, R-AG3)", () => {
  it("parses the ASCII hyphen and the em dash forms, first per id, never more than 20", () => {
    const message = [
      "All done.",
      "wouldfail-equivalent: m4 - the clamp makes both branches return max",
      "wouldfail-equivalent: m7 — dead code kept for the old API",
      "wouldfail-equivalent: m4 - a second reason for m4 is ignored",
      "wouldfail-equivalent: m9 - short",
    ].join("\n");
    expect(parseClaims(message)).toEqual([
      { id: "m4", reason: "the clamp makes both branches return max" },
      { id: "m7", reason: "dead code kept for the old API" },
    ]);
    const many = Array.from(
      { length: 30 },
      (_, i) => `wouldfail-equivalent: m${i} - reason number ${i} is long enough`,
    );
    expect(parseClaims(many.join("\n"))).toHaveLength(20);
    expect(parseClaims(null)).toEqual([]);
  });
});
