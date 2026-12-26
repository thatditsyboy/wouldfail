/**
 * TC-EXE-068: wouldfail turns vitest's module cache off by answering one private call of vitest's
 * (src/runners/module-cache.ts). This pins that call in the vitest versions installed here, so a
 * version that renames or moves it is red here before any run is WF-E331.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { nodeTreeFs } from "../../src/core/fs-port.ts";
import { resolveRunner } from "../../src/runners/detect.ts";
import { moduleCacheOf, NEWEST_READ } from "../../src/runners/module-cache.ts";
import { need, skipWithout } from "../harness/needs.ts";

const TEST_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const FOUR = join(TEST_DIR, ".deps", "vitest@4.1.12");

it("the newest vitest read is the one installed: a newer one must be read before it is trusted", () => {
  const { version } = resolveRunner(nodeTreeFs, dirname(TEST_DIR), "vitest");
  expect(version).toBe(NEWEST_READ.join("."));
  // SECURITY.md names the same version.
  const security = readFileSync(join(dirname(TEST_DIR), "SECURITY.md"), "utf8");
  expect(security).toContain(`vitest up to ${version} for this`);
});

/** All of vitest's own code, as installed under `dir`. */
const codeOf = (dir: string): string => {
  const chunks = join(dir, "node_modules", "vitest", "dist", "chunks");
  return readdirSync(chunks)
    .filter((n) => n.endsWith(".js"))
    .map((n) => readFileSync(join(chunks, n), "utf8"))
    .join("\n");
};

it("vitest 5 opens its index of a folder only after getCacheRoot, and keeps it where we clear it", () => {
  const code = codeOf(dirname(TEST_DIR));
  expect(code).toMatch(
    /getManifestEntries\(vitestConfig, environment\) \{\s*let entries = this\.manifestEntries\.get\(environment\);\s*if \(entries\) return entries;\s*const cacheRoot = this\.getCacheRoot\(vitestConfig\);\s*if \(cacheRoot == null\) return;/,
  );
  expect(code).toMatch(
    /Array\.from\(this\.manifests\.values\(\), \(manifest\) => this\.writeManifest/,
  );
});

describe.each([
  ["vitest 5", dirname(TEST_DIR)],
  ["vitest 4", FOUR],
])("%s", (name, dir) => {
  const vitest4 = name === "vitest 4";
  const missing = vitest4 && skipWithout(join(FOUR, "node_modules"));
  beforeEach(() => (vitest4 ? need(join(FOUR, "node_modules")) : undefined));
  const code = () => codeOf(dir);

  it.skipIf(missing)("has the cache, by its own code", () => {
    expect(moduleCacheOf(nodeTreeFs, resolveRunner(nodeTreeFs, dir, "vitest"))).toEqual({
      named: true,
      newer: false,
      owed: true,
    });
  });

  it.skipIf(missing)("keeps the cache object where the reporter looks for it", () => {
    expect(code()).toMatch(
      vitest4
        ? /this\._fsCache = new FileSystemModuleCache\(/
        : /this\._modules = new FileSystemModuleCache\(/,
    );
  });

  it.skipIf(missing)(
    "asks getMemoryCachePath first, only when the cache is on, and takes null as no",
    () => {
      // The whole start of `getCachePath`: the switch, then the call, then its answer.
      expect(code()).toMatch(
        /async getCachePath\(environment, moduleGraphModule\) \{\s*if \(!this\.fsCacheEnabled[^\n]*\) return null;\s*const moduleId = moduleGraphModule\.id;\s*const memoryCacheKey = this\.fsCache\.getMemoryCachePath\(environment, moduleId\);(?:\s*\/\/[^\n]*)*\s*if \(memoryCacheKey !== void 0\) return memoryCacheKey;/,
      );
    },
  );

  it.skipIf(missing)("reaches a cached file by no other way", () => {
    // One definition and one call; a second caller would need a look at what it does.
    expect(code().match(/\bgetMemoryCachePath\(/g)).toHaveLength(2);
    expect(code().match(/\bgenerateCachePath\(/g)).toHaveLength(2);
  });
});
