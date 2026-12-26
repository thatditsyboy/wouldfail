// Installs the test runners the execution tests drive into test/.deps/<runner>@<version>/ (gitignored),
// from the same lockfiles the bench-corpus job uses (bench/ci/deps/), with lifecycle scripts off.
// Tests that need a runner skip when its install is absent; CI runs this before the test step.
//   node scripts/test-deps.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./lib/common.mjs";

const SETS = [
  { dir: "js-vitest", name: "vitest" },
  { dir: "js-jest", name: "jest" },
];

for (const set of SETS) {
  const source = join(ROOT, "bench", "ci", "deps", set.dir);
  const lock = JSON.parse(readFileSync(join(source, "package-lock.json"), "utf8"));
  const version = lock.packages?.[`node_modules/${set.name}`]?.version;
  if (typeof version !== "string") {
    throw new Error(`test-deps: no ${set.name} version in ${set.dir}/package-lock.json`);
  }
  const target = join(ROOT, "test", ".deps", `${set.name}@${version}`);
  if (existsSync(join(target, "node_modules", set.name, "package.json"))) {
    console.log(`test-deps: ${set.name}@${version} already installed`);
    continue;
  }
  mkdirSync(target, { recursive: true });
  copyFileSync(join(source, "package.json"), join(target, "package.json"));
  copyFileSync(join(source, "package-lock.json"), join(target, "package-lock.json"));
  execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: target,
    stdio: "inherit",
  });
  console.log(`test-deps: installed ${set.name}@${version}`);
}
