// CycloneDX SBOM for a release (REL-23, TC-REL-009, PLAN §3.6.29 P9-R1). wouldfail has no runtime
// dependencies: the third-party code it ships is bundled by esbuild from devDependencies, so the
// SBOM lists exactly the packages the two bundles contain (the CLI's build/meta.json and the
// Action's build/action-meta.json), the same source the notices use (M-22). `npm sbom` would list
// the dev toolchain instead. No timestamp and no random serial number, so two builds of the same
// tag give the same bytes (REL-05).
//   node scripts/gen-sbom.mjs --out <file>      (after `npm run build`)
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { finish, isMain, ROOT, readJson } from "./lib/common.mjs";
import { bundledPackages } from "./lib/release-tree.mjs";

/** @param {string} name @param {string} version */
export function purl(name, version) {
  const path = name.startsWith("@") ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${path}@${version}`;
}

/**
 * Every file under `dir`, as `[relative posix path, sha256]`, sorted.
 * @param {string} dir
 * @param {string} [prefix]
 * @returns {[string, string][]}
 */
function fileHashes(dir, prefix = "") {
  /** @type {[string, string][]} */
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    if (statSync(path).isDirectory()) {
      out.push(...fileHashes(path, rel));
    } else if (!name.endsWith(".map")) {
      out.push([rel, createHash("sha256").update(readFileSync(path)).digest("hex")]);
    }
  }
  return out;
}

/**
 * @param {{ version: string, metafiles: import("esbuild").Metafile[], root?: string,
 *   distFiles?: [string, string][] }} input
 */
export function buildSbom({ version, metafiles, root = ROOT, distFiles = [] }) {
  const names = [...new Set(metafiles.flatMap((m) => bundledPackages(m)))].sort();
  const components = names.map((name) => {
    const pkg = /** @type {{ version?: string, license?: string }} */ (
      readJson(join(root, "node_modules", name, "package.json"))
    );
    const v = pkg.version ?? "0.0.0";
    return {
      type: "library",
      "bom-ref": purl(name, v),
      name,
      version: v,
      scope: "required",
      licenses: pkg.license === undefined ? [] : [{ license: { id: pkg.license } }],
      purl: purl(name, v),
      properties: [{ name: "wouldfail:delivery", value: "bundled by esbuild" }],
    };
  });
  const self = purl("wouldfail", version);
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      tools: { components: [{ type: "application", name: "wouldfail scripts/gen-sbom.mjs" }] },
      component: {
        type: "application",
        "bom-ref": self,
        name: "wouldfail",
        version,
        licenses: [{ license: { id: "MIT" } }],
        purl: self,
        externalReferences: [{ type: "vcs", url: "https://github.com/thatditsyboy/wouldfail" }],
        components: distFiles.map(([path, sha]) => ({
          type: "file",
          name: path,
          hashes: [{ alg: "SHA-256", content: sha }],
        })),
      },
    },
    components,
    dependencies: [
      { ref: self, dependsOn: components.map((c) => c["bom-ref"]) },
      ...components.map((c) => ({ ref: c["bom-ref"], dependsOn: [] })),
    ],
  };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const problems = [];
  try {
    if (values.out === undefined) {
      throw new Error("usage: gen-sbom.mjs --out <file>");
    }
    const { version } = /** @type {{ version: string }} */ (readJson(join(ROOT, "package.json")));
    const metafiles = ["meta.json", "action-meta.json"].map(
      (f) => /** @type {import("esbuild").Metafile} */ (readJson(join(ROOT, "build", f))),
    );
    const distFiles = fileHashes(join(ROOT, "dist")).map(
      /** @returns {[string, string]} */ ([p, h]) => [`dist/${p}`, h],
    );
    const sbom = buildSbom({ version, metafiles, distFiles });
    writeFileSync(values.out, `${JSON.stringify(sbom, null, 2)}\n`);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = finish("gen-sbom", problems, values.out ? [`wrote ${values.out}`] : []);
}
