// Until the first release the npm package is a placeholder: init must never install or suggest it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixture, type Fixture } from "./init-fixture.ts";

// Pinned here, so the cases still hold after the first version bump.
vi.mock("../../../src/core/version.ts", async (original) => ({
  ...(await original<typeof import("../../../src/core/version.ts")>()),
  VERSION: "0.0.0",
}));

const INSTALL_HINT = /(?:npm i|pnpm add|yarn add|bun add)\b/;

let fx: Fixture;
beforeEach(() => {
  fx = createFixture();
});
afterEach(() => fx.cleanup());

describe("init --agent before the first release", () => {
  for (const lockfile of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"]) {
    it(`refuses to install, and writes nothing (${lockfile})`, () => {
      fx.write("package.json", '{ "name": "app" }\n');
      fx.write(lockfile, "\n");
      const result = fx.run(["init", "--agent", "all"]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("not on npm yet");
      expect(fx.calls).toEqual([]);
      expect(fx.files()).toEqual([lockfile, "package.json"].sort());
      expect(result.stdout + result.stderr).not.toMatch(INSTALL_HINT);
    });
  }

  for (const flag of ["--dry-run", "--no-install"]) {
    it(`${flag} does not print an install command`, () => {
      fx.write("package.json", '{ "name": "app" }\n');
      const result = fx.run(["init", "--agent", "claude", flag]);
      expect(result.code).toBe(0);
      expect(fx.calls).toEqual([]);
      expect(result.stdout).toContain("not on npm yet");
      expect(result.stdout + result.stderr).not.toMatch(INSTALL_HINT);
    });
  }

  it("without a package.json it does not suggest an install either", () => {
    const result = fx.run(["init", "--agent", "skill"]);
    expect(result.code).toBe(0);
    expect(fx.calls).toEqual([]);
    expect(result.stdout).toContain("not on npm yet");
    expect(result.stdout + result.stderr).not.toMatch(INSTALL_HINT);
  });

  it("keeps a local copy that package.json already lists", () => {
    fx.write("package.json", '{ "devDependencies": { "wouldfail": "file:../wouldfail" } }\n');
    const result = fx.run(["init", "--agent", "skill"]);
    expect(result.code).toBe(0);
    expect(fx.calls).toEqual([]);
    expect(result.stdout).toContain("kept as it is, nothing installed");
  });
});
