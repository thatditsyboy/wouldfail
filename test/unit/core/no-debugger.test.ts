/**
 * P8-W7 (Phase 8 delta NB1): every wouldfail entry ignores SIGUSR1 and refuses the Node debugger.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { debuggerFlag } from "../../../src/core/no-debugger.ts";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

describe("TC-SEC-122: no debugger entry (P8-W7)", () => {
  it("names the flag from the command line or NODE_OPTIONS, or an inspector open without one", () => {
    expect(debuggerFlag([], undefined, undefined)).toBeNull();
    expect(debuggerFlag([], "--max-old-space-size=64", undefined)).toBeNull();
    expect(debuggerFlag(["--inspect-brk=0"], undefined, undefined)).toBe("--inspect-brk");
    expect(debuggerFlag([], " --no-warnings  --debug-port=1", undefined)).toBe("--debug-port");
    expect(debuggerFlag([], undefined, "ws://127.0.0.1:9229/x")).toBe("an open inspector");
  });

  it("each bundle entry ignores SIGUSR1 first; the Action entry also refuses the debugger", () => {
    const hook = read("src/hook/main.ts");
    expect(hook.indexOf("ignoreSigusr1();")).toBeLessThan(hook.indexOf("function "));
    const action = read("src/action/main.ts");
    expect(action.indexOf("ignoreSigusr1();")).toBeLessThan(action.indexOf("const trap"));
    expect(action.indexOf("ignoreSigusr1();")).toBeLessThan(action.indexOf("runAction(io)"));
    expect(action).toContain("debuggerFlag()");
  });

  it("a process with the listener opens no inspector on SIGUSR1 (control: one without does)", () => {
    const probe = (listen: boolean) =>
      spawnSync(
        process.execPath,
        [
          "-e",
          `${listen ? 'process.on("SIGUSR1", () => {});' : ""}
           process.kill(process.pid, "SIGUSR1");
           setTimeout(() => { process.stdout.write(String(require("node:inspector").url())); process.exit(0); }, 500);`,
        ],
        { encoding: "utf8", timeout: 20_000 },
      );
    const without = probe(false);
    expect(without.stdout).toMatch(/^ws:\/\//);
    const withListener = probe(true);
    expect(withListener.stdout).toBe("undefined");
    expect(withListener.stderr).not.toContain("Debugger listening");
  });
});
