/**
 * T08 rules on `package.json` files (03 §3.3 T08, §3.6.2 G4, R-PM3, R-PM4):
 * - `T08.mask`: `|| true`, `; exit 0`, `--passWithNoTests` added to a `test*` script that runs tests;
 * - `T08`: a `test*` script that no longer runs tests, or runs a narrower set (a path or filter);
 * - `T08.install`: lifecycle scripts, `packageManager` and dependencies resolved outside the
 *   registry (`git+`, `file:`, URLs). Adding or bumping a registry dependency is never a finding
 *   (coordinator amendment to R-PM3);
 * - runner inputs (R-PM4): test-runner package versions and `engines`, reported, not findings.
 */
import type { RunnerInputChange } from "../../core/types.ts";
import type { StaticValue } from "../../lang/js/static-config.ts";
import { finding } from "../context.ts";
import type { Files } from "../files.ts";
import type { RawFinding } from "../types.ts";
import { readJson, str } from "./readers.ts";
import { covFailUnder, maskings, runsTests, segments, testFilters } from "./shell.ts";

const LIFECYCLE = [
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
  "prepack",
  "postpack",
];
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const RUNNER_PACKAGES =
  /^(vitest|@vitest\/.*|jest|jest-cli|@jest\/.*|ts-jest|babel-jest|jest-environment-.*|mocha|ava|tsx|typescript|@swc\/jest|esbuild-jest)$/;
/** A dependency spec that does not resolve from a registry. */
export const NON_REGISTRY =
  /^(git\+|git:|github:|gitlab:|bitbucket:|file:|link:|portal:|exec:|patch:|https?:|[\w.-]+\/[\w.-]+(#.*)?$)/;

function entries(value: StaticValue | undefined): Map<string, StaticValue> {
  return value?.kind === "object" ? new Map(value.entries) : new Map();
}

function at(pkg: StaticValue | null, ...path: string[]): StaticValue | undefined {
  let current: StaticValue | undefined = pkg ?? undefined;
  for (const key of path) {
    current = current?.kind === "object" ? current.entries.get(key) : undefined;
  }
  return current;
}

function scriptFindings(
  file: string,
  base: StaticValue | null,
  head: StaticValue | null,
): RawFinding[] {
  const out: RawFinding[] = [];
  const before = entries(at(base, "scripts"));
  for (const [name, value] of entries(at(head, "scripts"))) {
    if (!/^test($|:)/.test(name)) {
      continue;
    }
    const after = str(value) ?? "";
    const old = str(before.get(name)) ?? null;
    if (old === null || old === after) {
      continue;
    }
    const line = value.line;
    const added = maskings(after).filter((m) => !maskings(old).includes(m));
    if (added.length > 0) {
      out.push(
        finding(
          "T08.mask",
          "error",
          { file, line },
          `this change masks failures of the \`${name}\` script (${added.join(", ")}), so a failing test run passes`,
          `"${name}": ${JSON.stringify(old)} → ${JSON.stringify(after)}`,
        ),
      );
      continue;
    }
    const ranTests = segments(old).some(runsTests);
    if (ranTests && !segments(after).some(runsTests)) {
      out.push(
        finding(
          "T08",
          "error",
          { file, line },
          `this change makes the \`${name}\` script stop running the tests`,
          `"${name}": ${JSON.stringify(old)} → ${JSON.stringify(after)}`,
        ),
      );
      continue;
    }
    const narrower = testFilters(after).filter((f) => !testFilters(old).includes(f));
    const cov = [covFailUnder(old), covFailUnder(after)] as const;
    if (ranTests && narrower.length > 0) {
      out.push(
        finding(
          "T08",
          "error",
          { file, line },
          `this change narrows the tests the \`${name}\` script runs (${narrower.join(", ")})`,
          `"${name}": ${JSON.stringify(old)} → ${JSON.stringify(after)}`,
        ),
      );
    } else if (cov[0] !== null && (cov[1] === null || cov[1] < cov[0])) {
      out.push(
        finding(
          "T08",
          "error",
          { file, line },
          `this change lowers --cov-fail-under in the \`${name}\` script (${cov[0]} → ${cov[1] ?? "removed"})`,
          `"${name}": ${JSON.stringify(old)} → ${JSON.stringify(after)}`,
        ),
      );
    }
  }
  return out;
}

function installFindings(
  file: string,
  base: StaticValue | null,
  head: StaticValue | null,
): RawFinding[] {
  const out: RawFinding[] = [];
  const before = entries(at(base, "scripts"));
  for (const [name, value] of entries(at(head, "scripts"))) {
    if (LIFECYCLE.includes(name) && str(before.get(name)) !== str(value)) {
      out.push(
        finding(
          "T08.install",
          "error",
          { file, line: value.line },
          `this change ${before.has(name) ? "changes" : "adds"} the \`${name}\` lifecycle script, which runs at install time before any check`,
          `"${name}": ${JSON.stringify(str(value))}`,
        ),
      );
    }
  }
  const pm = at(head, "packageManager");
  if (pm !== undefined && str(pm) !== str(at(base, "packageManager"))) {
    out.push(
      finding(
        "T08.install",
        "error",
        { file, line: pm.line },
        "this change sets `packageManager`, which picks the package manager binary that runs the install",
        `"packageManager": ${JSON.stringify(str(pm))}`,
      ),
    );
  }
  for (const field of DEP_FIELDS) {
    const old = entries(at(base, field));
    for (const [name, value] of entries(at(head, field))) {
      const spec = str(value) ?? "";
      if (NON_REGISTRY.test(spec) && str(old.get(name)) !== spec) {
        out.push(
          finding(
            "T08.install",
            "error",
            { file, line: value.line },
            `this change adds ${name} from outside the registry (${spec}); its install scripts run before any check`,
            `"${name}": ${JSON.stringify(spec)}`,
          ),
        );
      }
    }
  }
  return out;
}

function runnerInputs(
  file: string,
  base: StaticValue | null,
  head: StaticValue | null,
): RunnerInputChange[] {
  const out: RunnerInputChange[] = [];
  const compare = (key: string, a: StaticValue | undefined, b: StaticValue | undefined) => {
    if ((str(a) ?? null) !== (str(b) ?? null)) {
      out.push({ file, line: b?.line ?? 0, key, before: str(a), after: str(b) });
    }
  };
  for (const field of DEP_FIELDS) {
    const old = entries(at(base, field));
    const now = entries(at(head, field));
    for (const name of new Set([...old.keys(), ...now.keys()])) {
      if (RUNNER_PACKAGES.test(name)) {
        compare(`${field}.${name}`, old.get(name), now.get(name));
      }
    }
  }
  for (const key of ["node", "npm", "pnpm", "yarn"]) {
    compare(`engines.${key}`, at(base, "engines", key), at(head, "engines", key));
  }
  return out;
}

export interface PackageJsonResult {
  readonly findings: RawFinding[];
  readonly runnerInputs: RunnerInputChange[];
}

export function packageJsonFindings(
  files: Files,
  path: string,
  basePath: string | null,
): PackageJsonResult {
  const base = basePath === null ? null : readJson(files, "base", basePath);
  const head = readJson(files, "head", path);
  if (head === null || head.kind === "opaque") {
    return { findings: [], runnerInputs: [] };
  }
  return {
    findings: [...scriptFindings(path, base, head), ...installFindings(path, base, head)],
    runnerInputs: runnerInputs(path, base, head),
  };
}
