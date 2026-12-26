import { describe, expect, it } from "vitest";
import { DISABLE_SIGUSR1, nodeChildFlags } from "../../../src/exec/node-flags.ts";

describe("P8-W7 / P8-25 --disable-sigusr1 only on wouldfail's own Node", () => {
  const real = (map: Record<string, string>) => (p: string) => map[p] ?? null;

  it("adds the flag when the child's node is wouldfail's own (through a symlink too)", () => {
    expect(nodeChildFlags("/usr/local/bin/node", "/usr/local/bin/node", real({}))).toEqual([
      DISABLE_SIGUSR1,
    ]);
    const links = real({
      "/opt/bin/node": "/opt/node-24/bin/node",
      "/x/node": "/opt/node-24/bin/node",
    });
    expect(nodeChildFlags("/opt/bin/node", "/x/node", links)).toEqual([DISABLE_SIGUSR1]);
  });

  it("adds nothing for the project's own node, which may not know the flag", () => {
    expect(
      nodeChildFlags("/home/u/.nvm/node-20/bin/node", "/usr/local/bin/node", real({})),
    ).toEqual([]);
  });
});
