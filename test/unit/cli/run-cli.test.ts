import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseCliArgs, suggestFlag } from "../../../src/cli/args.ts";
import { helpText } from "../../../src/cli/help.ts";
import { FR103 } from "../../harness/diagnostics.ts";
import { runInProcess } from "../../harness/run-cli.ts";

const { version } = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as { version: string };
const outside = mkdtempSync(join(tmpdir(), "wf-cli-"));
afterAll(() => rmSync(outside, { recursive: true, force: true }));

const run = (argv: string[]) => runInProcess(argv, outside);

describe("runCli basics", () => {
  it.each([["--version"], ["-v"]])("%s prints the package version and exits 0", (flag) => {
    expect(run([flag])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
  });

  it.each([["--help"], ["-h"]])("%s prints help to stdout and exits 0", (flag) => {
    const result = run([flag]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(helpText());
    expect(result.stdout).toContain("--warn-below <pct>");
  });

  it("TC-CLI-003: rejects an unknown flag with WF-E201, exit 2 and a suggestion", () => {
    const result = run(["--fail-bellow", "5"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain("WF-E201: unknown flag --fail-bellow");
    expect(result.stderr).toContain("--fail-below");
  });

  it("rejects a bad closed value and a bad numeric flag value", () => {
    expect(run(["--format", "html"]).stderr).toContain("--format must be one of");
    const budget = run(["--budget", "9"]);
    expect(budget.code).toBe(2);
    expect(budget.stderr).toContain("WF-E201: --budget must be an integer from 10 to 3600");
  });

  it("outside a repository, run and doctor exit 3 with WF-E301", () => {
    for (const argv of [[], ["doctor"]]) {
      const result = run(argv);
      expect(result.code).toBe(3);
      expect(result.stderr).toMatch(FR103);
      expect(result.stderr).toContain("WF-E301");
    }
  });

  it("schema without a name exits 2 with WF-E201, never a pass", () => {
    for (const argv of [["schema"], ["schema", "agent-feedback"], ["schema", "nope"]]) {
      const result = run(argv);
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(FR103);
      expect(result.stderr).not.toMatch(/^\s+at /m);
    }
  });

  it("schema config prints the committed schema byte for byte", () => {
    const result = run(["schema", "config"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      readFileSync(new URL("../../../schema/config.v1.json", import.meta.url), "utf8"),
    );
  });

  it("hook exits 0 on every path and allows the stop (D10, review m12)", () => {
    for (const argv of [
      ["hook", "claude"],
      ["hook"],
      ["--debug", "hook", "codex"],
      ["hook", "claude", "--nope"],
      ["--fail-below", "abc", "hook", "claude"],
      ["--config", "x.json", "--fail-below", "0", "hook", "claude", "main...HEAD"],
    ]) {
      const result = run(argv);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toHaveProperty("systemMessage");
    }
  });
});

describe("TC-XPL-007 / TC-ERR-001f: Windows is refused with WF-E315 (platform stub)", () => {
  const win = (argv: string[]) =>
    runInProcess(
      argv,
      outside,
      { PATH: process.env["PATH"], HOME: process.env["HOME"] },
      {
        platform: "win32",
      },
    );

  it.each([[["main...HEAD"]], [["main...HEAD", "--dry-run"]], [[]]])(
    "wouldfail %j on win32: exit 3, WF-E315 with the WSL hint, before anything else",
    (argv) => {
      const result = win(argv);
      expect(result.code).toBe(3);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(FR103);
      expect(result.stderr).toContain("WF-E315");
      expect(result.stderr).toContain("WSL");
      expect(result.stderr).toContain("--unsupported-platform");
      expect(result.stderr).not.toMatch(/^\s+at /m);
    },
  );

  it("--unsupported-platform goes on to the run (here: not a git repository, WF-E301)", () => {
    const result = win(["main...HEAD", "--unsupported-platform"]);
    expect(result.stderr).not.toContain("WF-E315");
    expect(result.stderr).toContain("WF-E301");
  });

  it("doctor and --version are not refused", () => {
    expect(win(["--version"]).code).toBe(0);
    expect(win(["doctor"]).stderr).not.toContain("WF-E315");
  });
});

describe("parseCliArgs", () => {
  it("treats the first positional as a range unless it is a command", () => {
    const parsed = parseCliArgs(["main...HEAD", "--warn-below", "90"]);
    expect(parsed.kind === "run" && parsed.options.range).toBe("main...HEAD");
    const doctor = parseCliArgs(["doctor", "main"]);
    expect(doctor.kind === "doctor" && doctor.options.range).toBe("main");
    const explicit = parseCliArgs(["run", "A..B", "--debug", "--log-format", "json"]);
    expect(explicit.kind === "run" && explicit.options).toMatchObject({
      range: "A..B",
      verbosity: "debug",
      logFormat: "json",
    });
  });

  it("refuses two ranges", () => {
    expect(() => parseCliArgs(["a...b", "c...d"])).toThrow(/at most one range/);
  });

  it("collects repeatable flags", () => {
    const parsed = parseCliArgs(["--exclude", "a/**", "--exclude", "b/**"]);
    expect(parsed.kind === "run" && parsed.options.flags["exclude"]).toEqual(["a/**", "b/**"]);
  });
});

describe("m7: commands without a range refuse extra input (WF-E201)", () => {
  it.each([
    [["schema", "report", "extra"], /takes one argument/],
    [["report-path", "extra"], /takes no arguments/],
    [["demo", "HEAD~3"], /takes no arguments/],
    [["--demo", "--format", "json"], /does not take --format/],
    [["report-path", "--no-bail"], /does not take --no-bail/],
  ])("%j", (argv, message) => {
    expect(() => parseCliArgs(argv)).toThrow(message);
  });

  it("output flags are still accepted", () => {
    expect(parseCliArgs(["demo", "--verbose", "--no-color"])).toEqual({
      kind: "demo",
      verbose: true,
    });
    expect(parseCliArgs(["schema", "config", "--quiet"])).toEqual({
      kind: "schema",
      name: "config",
    });
    expect(parseCliArgs(["report-path", "--debug"])).toEqual({ kind: "report-path" });
  });
});

describe("review dm4: wouldfail help", () => {
  it("is the help command, not a range", () => {
    expect(parseCliArgs(["help"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["help", "--no-color"])).toEqual({ kind: "help" });
    expect(() => parseCliArgs(["help", "extra"])).toThrow(/takes no arguments/);
    expect(() => parseCliArgs(["help", "--format", "json"])).toThrow(/does not take --format/);
  });
});

describe("suggestFlag", () => {
  it("suggests close flags only", () => {
    expect(suggestFlag("--hepl")).toBe("--help");
    expect(suggestFlag("--fail-bellow")).toBe("--fail-below");
    expect(suggestFlag("--completely-different")).toBeUndefined();
  });
});
