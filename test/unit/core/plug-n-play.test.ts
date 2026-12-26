// WF-E333: Plug'n'Play installs are not supported in v0.1.0, so
// they are named, with the one-line fix, before anything else fails on the missing node_modules.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeFs } from "../../../src/core/fs-port.ts";
import { declaresJsRunner, plugNPlay } from "../../../src/core/plug-n-play.ts";

let made: string[] = [];
afterEach(() => {
  for (const dir of made) {
    rmSync(dir, { recursive: true, force: true });
  }
  made = [];
});

function project(files: Record<string, string>, dirs: readonly string[] = []): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wf-pnp-")));
  made.push(dir);
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  for (const name of dirs) {
    mkdirSync(join(dir, name));
  }
  return dir;
}

const YARN_FIX = "set `nodeLinker: node-modules` in .yarnrc.yml, then run `yarn install`";

describe("plugNPlay: which installs are Plug'n'Play", () => {
  it("a .pnp.cjs or .pnp.js is Plug'n'Play, with Yarn's fix", () => {
    for (const name of [".pnp.cjs", ".pnp.js"]) {
      const found = plugNPlay(nodeFs, project({ [name]: "" }));
      expect(found?.fix).toBe(YARN_FIX);
      expect(found?.why).toContain(name);
    }
  });

  it("nodeLinker: pnp in .yarnrc.yml is Plug'n'Play; node-modules is not", () => {
    expect(plugNPlay(nodeFs, project({ ".yarnrc.yml": "nodeLinker: pnp\n" }))?.fix).toBe(YARN_FIX);
    expect(plugNPlay(nodeFs, project({ ".yarnrc.yml": 'nodeLinker: "pnp" # yes\n' }))).not.toBe(
      null,
    );
    expect(plugNPlay(nodeFs, project({ ".yarnrc.yml": "nodeLinker: node-modules\n" }))).toBe(null);
    expect(plugNPlay(nodeFs, project({ ".yarnrc.yml": "nodeLinker: pnpm\n" }))).toBe(null);
  });

  it("Yarn 2+ with no nodeLinker and no node_modules is Plug'n'Play, Yarn's default", () => {
    const yarn4 = { "package.json": '{ "packageManager": "yarn@4.19.0" }' };
    expect(plugNPlay(nodeFs, project(yarn4))?.why).toContain("by default");
    expect(plugNPlay(nodeFs, project(yarn4, ["node_modules"]))).toBe(null);
    expect(plugNPlay(nodeFs, project({ ".yarnrc.yml": "enableTelemetry: false\n" }))).not.toBe(
      null,
    );
    expect(
      plugNPlay(nodeFs, project({ "package.json": '{ "packageManager": "yarn@1.22.22" }' })),
    ).toBe(null);
  });

  it("pnpm: nodeLinker pnp with symlink false is refused; pnp alone, or in .npmrc, is not", () => {
    const unlinked = { "pnpm-workspace.yaml": "nodeLinker: pnp\nsymlink: false\n", ".pnp.cjs": "" };
    expect(plugNPlay(nodeFs, project(unlinked))?.fix).toBe(
      "remove `symlink: false` from pnpm-workspace.yaml, then run `pnpm install`",
    );
    expect(plugNPlay(nodeFs, project({ "pnpm-workspace.yaml": "nodeLinker: pnp\n" }))).toBe(null);
    // pnpm 12 reads nodeLinker only from pnpm-workspace.yaml (pnpm.io/settings).
    expect(plugNPlay(nodeFs, project({ ".npmrc": "node-linker=pnp\n" }))).toBe(null);
  });

  it("a .pnp.cjs beside a node_modules that holds the runner or wouldfail is usable", () => {
    for (const name of ["vitest", "jest", "wouldfail"]) {
      const dir = project({ ".pnp.cjs": "", "pnpm-workspace.yaml": "nodeLinker: pnp\n" });
      mkdirSync(join(dir, "node_modules", name), { recursive: true });
      writeFileSync(join(dir, "node_modules", name, "package.json"), "{}");
      expect(plugNPlay(nodeFs, dir)).toBe(null);
    }
    // Only pnpm's own dot folders, as with symlink: false: still refused.
    const bare = project({ ".pnp.cjs": "" }, ["node_modules"]);
    mkdirSync(join(bare, "node_modules", ".pnpm"));
    expect(plugNPlay(nodeFs, bare)).not.toBe(null);
  });

  it("an npm project, with or without node_modules, is not", () => {
    expect(plugNPlay(nodeFs, project({ "package.json": "{}" }))).toBe(null);
    expect(plugNPlay(nodeFs, project({ "package.json": "{}" }, ["node_modules"]))).toBe(null);
  });

  it("declaresJsRunner reads only the root's own dependencies", () => {
    expect(
      declaresJsRunner(nodeFs, project({ "package.json": '{"devDependencies":{"vitest":"4"}}' })),
    ).toBe(true);
    expect(
      declaresJsRunner(nodeFs, project({ "package.json": '{"dependencies":{"jest":"29"}}' })),
    ).toBe(true);
    expect(
      declaresJsRunner(nodeFs, project({ "package.json": '{"workspaces":["packages/*"]}' })),
    ).toBe(false);
    expect(declaresJsRunner(nodeFs, project({ "pyproject.toml": "" }))).toBe(false);
    expect(declaresJsRunner(nodeFs, project({ "package.json": "{ broken" }))).toBe(false);
  });
});
