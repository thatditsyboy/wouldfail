import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, type Metafile } from "esbuild";
import { describe, expect, it } from "vitest";
import { bundleOptions } from "../../../scripts/build.mjs";
import {
  BUNDLE_ALLOWLIST,
  checkManifest,
  checkMetafile,
  checkPackedFiles,
  packageOf,
} from "../../../scripts/check-deps.mjs";
import { MAX_CLI_BYTES } from "../../../scripts/check-size.mjs";
import { ROOT } from "../../../scripts/lib/common.mjs";

/** Probe entries live under build/ (git-ignored) so bare imports resolve from the repo's node_modules. */
function probeDir(): string {
  mkdirSync(join(ROOT, "build"), { recursive: true });
  return mkdtempSync(join(ROOT, "build", "probe-"));
}

describe("checkManifest (Q2, TC-REL-003)", () => {
  it("accepts an explicit empty dependencies object", () => {
    expect(checkManifest({ dependencies: {}, scripts: { build: "x" } })).toEqual([]);
  });

  it("requires dependencies to be declared and empty", () => {
    expect(checkManifest({})).toHaveLength(1);
    expect(checkManifest({ dependencies: { picomatch: "4.0.7" } })[0]).toContain("must be empty");
  });

  it.each(["preinstall", "install", "postinstall", "prepare"])("rejects the %s script", (name) => {
    expect(checkManifest({ dependencies: {}, scripts: { [name]: "node x.js" } })[0]).toContain(
      name,
    );
  });

  it.each(["peerDependencies", "optionalDependencies", "bundleDependencies"])(
    "rejects %s",
    (field) => {
      expect(checkManifest({ dependencies: {}, [field]: {} })[0]).toContain(field);
    },
  );
});

describe("packageOf", () => {
  it("finds plain and scoped package names, including nested node_modules", () => {
    expect(packageOf("node_modules/picomatch/lib/picomatch.js")).toBe("picomatch");
    expect(packageOf("node_modules/@babel/parser/lib/index.js")).toBe("@babel/parser");
    expect(packageOf("node_modules/a/node_modules/@x/y/i.js")).toBe("@x/y");
    expect(packageOf("src/cli/main.ts")).toBeUndefined();
  });
});

function meta(inputs: Record<string, string[]>): Metafile {
  return {
    inputs: Object.fromEntries(
      Object.entries(inputs).map(([path, imports]) => [
        path,
        { bytes: 1, imports: imports.map((p) => ({ path: p, kind: "import-statement" as const })) },
      ]),
    ),
    outputs: {},
  };
}

describe("checkMetafile (Q2, TC-REL-004)", () => {
  it("passes a bundle with no third-party code", () => {
    expect(checkMetafile(meta({ "src/cli/main.ts": [] }))).toEqual({
      problems: [],
      direct: [],
      total: [],
    });
  });

  it("flags a package outside the allowlist", () => {
    const result = checkMetafile(
      meta({
        "src/a.ts": ["node_modules/left-pad/index.js"],
        "node_modules/left-pad/index.js": [],
      }),
    );
    expect(result.problems[0]).toContain('"left-pad" is not in the allowlist');
  });

  it("enforces the direct-import budget", () => {
    const libs = ["@babel/parser", "picomatch", "smol-toml", "@babel/types"];
    const inputs: Record<string, string[]> = {
      "src/a.ts": libs.map((l) => `node_modules/${l}/i.js`),
    };
    for (const lib of libs) {
      inputs[`node_modules/${lib}/i.js`] = [];
    }
    expect(checkMetafile(meta(inputs)).problems).toContain(
      "4 directly imported packages, budget is 3",
    );
  });

  it("the real bundler output with every allowlisted library stays in budget", async () => {
    const dir = probeDir();
    try {
      const entry = join(dir, "entry.ts");
      writeFileSync(
        entry,
        [
          'import { parse } from "@babel/parser";',
          'import picomatch from "picomatch";',
          'import { parse as parseToml } from "smol-toml";',
          "export const probe = [parse, picomatch, parseToml];",
        ].join("\n"),
      );
      const result = await build(
        bundleOptions({ entryPoints: { probe: entry }, outdir: dir, version: "0.0.0" }),
      );
      const verdict = checkMetafile(result.metafile as Metafile);
      expect(verdict.problems).toEqual([]);
      expect(verdict.direct).toEqual(["@babel/parser", "picomatch", "smol-toml"]);
      expect(verdict.total.every((name) => BUNDLE_ALLOWLIST.includes(name))).toBe(true);
      // Early signal for Q9: the heaviest realistic bundle still fits the dist/cli.mjs budget.
      expect(statSync(join(dir, "probe.mjs")).size).toBeLessThan(MAX_CLI_BYTES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the real bundler output with a non-allowlisted library fails", async () => {
    const dir = probeDir();
    try {
      const entry = join(dir, "entry.ts");
      writeFileSync(entry, 'import fc from "fast-check";\nexport const probe = fc;\n');
      const result = await build(
        bundleOptions({ entryPoints: { probe: entry }, outdir: dir, version: "0.0.0" }),
      );
      expect(checkMetafile(result.metafile as Metafile).problems.join("\n")).toContain(
        '"fast-check"',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("checkPackedFiles (TC-REL-002/003)", () => {
  const minimal = ["LICENSE", "bin/wouldfail.cjs", "dist/cli.mjs", "package.json"];

  it("accepts the allowlisted layout", () => {
    expect(
      checkPackedFiles([...minimal, "python/wouldfail_helper.py", "examples/retry/README.md"]),
    ).toEqual([]);
  });

  it("rejects stray files, tests, native builds and sourcemaps", () => {
    const problems = checkPackedFiles([
      ...minimal,
      "src/cli/main.ts",
      "python/tests/test_x.py",
      "dist/binding.gyp",
      "dist/cli.mjs.map",
    ]);
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).toContain('"dist/cli.mjs.map" is a sourcemap');
  });

  it("requires the entry points", () => {
    expect(checkPackedFiles(["LICENSE"])).toHaveLength(2);
  });
});
