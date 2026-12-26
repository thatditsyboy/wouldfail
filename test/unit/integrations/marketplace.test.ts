/**
 * The root Claude Code marketplace (.claude-plugin/marketplace.json), which `claude plugin
 * marketplace add thatditsyboy/wouldfail` reads: it names the plugin folder, carries no version
 * of its own (plugin.json has the one version, which scripts/set-version.mjs bumps), and its owner
 * is the plugin's author, with no email or other personal detail. It never ships in the npm
 * tarball: package.json `files` has no `.claude-plugin/`, and check-deps allowlists the tarball.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const read = (path: string) =>
  JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Record<string, unknown>;

describe("the Claude Code marketplace manifest", () => {
  const market = read(".claude-plugin/marketplace.json") as {
    name: string;
    owner: Record<string, unknown>;
    description?: string;
    plugins: Array<
      { name: string; source: string; description?: string } & Record<string, unknown>
    >;
  } & Record<string, unknown>;
  const plugin = read("integrations/claude-plugin/.claude-plugin/plugin.json") as {
    name: string;
    author: { name: string };
  };

  it("lists exactly the plugin folder, under the plugin's own name", () => {
    expect(market.name).toBe("wouldfail");
    expect(market.plugins).toHaveLength(1);
    const [entry] = market.plugins;
    expect(entry?.name).toBe(plugin.name);
    expect(entry?.source).toBe("./integrations/claude-plugin");
    expect(existsSync(join(ROOT, "integrations/claude-plugin/.claude-plugin/plugin.json"))).toBe(
      true,
    );
  });

  it("has the plugin author as owner, and no other personal detail", () => {
    expect(market.owner).toEqual({ name: plugin.author.name });
    expect(JSON.stringify(market)).not.toMatch(/@|email|url|homepage/i);
  });

  it("states no version, so it cannot fall behind plugin.json", () => {
    expect(JSON.stringify(market)).not.toMatch(/"version"|"metadata"/);
  });

  it("is not in the npm tarball", () => {
    const files = (read("package.json") as { files: string[] }).files;
    expect(files.some((f) => f.includes(".claude-plugin"))).toBe(false);
  });
});
