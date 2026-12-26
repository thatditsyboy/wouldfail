import { describe, expect, it } from "vitest";
import { resolveTrustedBinary, trustedPath } from "../../../src/core/trusted-bin.ts";
import { gitBinary, gitEnv } from "../../../src/git/exec.ts";

const probe = (files: Record<string, string>) => ({
  realExecutable: (path: string) => files[path] ?? null,
});

const env = {
  GITHUB_WORKSPACE: "/home/runner/work/w/w",
  RUNNER_TEMP: "/home/runner/work/_temp",
  HOME: "/home/runner",
};

describe("trusted git and ps in Action mode (R-PM3, N-PM-6)", () => {
  it("takes the first system copy and never consults PATH", () => {
    const found = resolveTrustedBinary(
      "git",
      { ...env, PATH: "/home/runner/work/_temp/fake:/usr/bin" },
      probe({ "/usr/bin/git": "/usr/bin/git" }),
    );
    expect(found).toBe("/usr/bin/git");
  });

  it("refuses a system path that resolves into the workspace, runner temp or HOME", () => {
    const files = {
      "/usr/bin/git": "/home/runner/work/_temp/fake/git",
      "/bin/git": "/home/runner/bin/git",
      "/usr/local/bin/git": "/home/runner/work/w/w/node_modules/.bin/git",
    };
    expect(resolveTrustedBinary("git", env, probe(files))).toBeNull();
    expect(resolveTrustedBinary("ps", env, probe({ "/bin/ps": "/bin/ps" }))).toBe("/bin/ps");
  });

  it("git runs by absolute path with a fixed PATH only in Action context", () => {
    expect(gitBinary("cli", env)).toBe("git");
    expect(gitBinary("hook", env)).toBe("git");
    expect(gitBinary("action", env, probe({ "/usr/bin/git": "/usr/bin/git" }))).toBe(
      "/usr/bin/git",
    );
    expect(() => gitBinary("action", env, probe({}))).toThrow(/no trusted git binary/);
    expect(
      gitEnv({ ...env, PATH: "/home/runner/work/_temp/fake:/usr/bin" }, "action")["PATH"],
    ).toBe(trustedPath());
    expect(gitEnv({ PATH: "/x:/usr/bin" }, "cli")["PATH"]).toBe("/x:/usr/bin");
  });
});
