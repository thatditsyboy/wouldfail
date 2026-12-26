/**
 * T08 coverage thresholds and `passWithNoTests` (03 §3.3 T08 row 1, §3.6.2 G4, premortem M10).
 * Each tool's **effective** value is computed at base and at head, following the tool's own file
 * precedence (a new `.coveragerc` shadows `pyproject.toml`, a new `vitest.config.ts` shadows
 * `vite.config.ts`), and those are compared: a lowered or removed threshold is an error, and a
 * literal that became an expression is an error too, never a "cannot evaluate" warning.
 */
import type { StaticValue } from "../../lang/js/static-config.ts";
import { finding } from "../context.ts";
import type { Files } from "../files.ts";
import type { RawFinding } from "../types.ts";
import { exists, num, readAny, type Side, strings } from "./readers.ts";

const JS_EXT = ["ts", "mts", "cts", "js", "mjs", "cjs"];
const VITEST_FILES = JS_EXT.map((e) => `vitest.config.${e}`);
const VITE_FILES = JS_EXT.map((e) => `vite.config.${e}`);
const JEST_FILES = [...JS_EXT, "json"].map((e) => `jest.config.${e}`);
const METRICS = new Set(["lines", "branches", "functions", "statements", "perFile"]);

/** A named setting with its value and where it is set. */
export interface Setting {
  readonly key: string;
  readonly value: StaticValue | undefined;
  readonly file: string;
}

/** The settings one tool reads, as `key → setting`, from the file the tool would pick. */
export interface Effective {
  readonly file: string | null;
  readonly settings: Map<string, Setting>;
  /** The value the settings' dotted keys start from, to anchor a removed key (TC-TMP-802). */
  readonly root?: StaticValue | undefined;
}

/** The line of the deepest part of `key` that still exists under `root` (a removed key). */
function anchorLine(root: StaticValue | undefined, key: string): number {
  let current = root;
  let line = root?.line ?? 0;
  for (const part of key.replace(/^addopts .*/, "addopts").split(".")) {
    current = current?.kind === "object" ? current.entries.get(part) : undefined;
    if (current === undefined) {
      break;
    }
    line = current.line;
  }
  return line;
}

function within(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

function firstExisting(
  files: Files,
  side: Side,
  dir: string,
  names: readonly string[],
): string | null {
  return names.map((n) => within(dir, n)).find((p) => exists(files, side, p)) ?? null;
}

/** Numeric leaves under `node`, keyed by dotted path (`thresholds.lines`, `global.branches`). */
function leaves(
  node: StaticValue | undefined,
  prefix: string,
  file: string,
  out: Map<string, Setting>,
): void {
  if (node === undefined) {
    return;
  }
  if (node.kind === "object") {
    for (const [k, v] of node.entries) {
      leaves(v, prefix === "" ? k : `${prefix}.${k}`, file, out);
    }
    return;
  }
  out.set(prefix, { key: prefix, value: node, file });
}

function entry(node: StaticValue | undefined, ...path: string[]): StaticValue | undefined {
  let current = node;
  for (const key of path) {
    current = current?.kind === "object" ? current.entries.get(key) : undefined;
  }
  return current;
}

function vitest(files: Files, side: Side, dir: string): Effective {
  const file =
    firstExisting(files, side, dir, VITEST_FILES) ?? firstExisting(files, side, dir, VITE_FILES);
  const settings = new Map<string, Setting>();
  if (file !== null) {
    const config = readAny(files, side, file) ?? undefined;
    const coverage = entry(config, "test", "coverage");
    leaves(entry(coverage, "thresholds"), "test.coverage.thresholds", file, settings);
    for (const metric of METRICS) {
      const legacy = entry(coverage, metric);
      if (legacy !== undefined) {
        settings.set(`test.coverage.${metric}`, {
          key: `test.coverage.${metric}`,
          value: legacy,
          file,
        });
      }
    }
    const pass = entry(config, "test", "passWithNoTests");
    if (pass !== undefined) {
      settings.set("test.passWithNoTests", { key: "test.passWithNoTests", value: pass, file });
    }
    return { file, settings, root: config };
  }
  return { file, settings };
}

/** jest reads `jest.config.*`, else `package.json#jest`. */
export function jestConfig(
  files: Files,
  side: Side,
  dir: string,
): { file: string | null; config: StaticValue | undefined } {
  const file = firstExisting(files, side, dir, JEST_FILES);
  if (file !== null) {
    return { file, config: readAny(files, side, file) ?? undefined };
  }
  const pkg = within(dir, "package.json");
  const jest = exists(files, side, pkg)
    ? entry(readAny(files, side, pkg) ?? undefined, "jest")
    : undefined;
  return { file: jest === undefined ? null : pkg, config: jest };
}

function jest(files: Files, side: Side, dir: string): Effective {
  const { file, config } = jestConfig(files, side, dir);
  const settings = new Map<string, Setting>();
  if (file !== null) {
    leaves(entry(config, "coverageThreshold"), "coverageThreshold", file, settings);
    const pass = entry(config, "passWithNoTests");
    if (pass !== undefined) {
      settings.set("passWithNoTests", { key: "passWithNoTests", value: pass, file });
    }
  }
  return { file, settings, root: config };
}

function nycLike(
  files: Files,
  side: Side,
  dir: string,
  names: readonly string[],
  pkgKey: string,
): Effective {
  const file = firstExisting(files, side, dir, names);
  const pkg = within(dir, "package.json");
  const config =
    file !== null
      ? (readAny(files, side, file) ?? undefined)
      : exists(files, side, pkg)
        ? entry(readAny(files, side, pkg) ?? undefined, pkgKey)
        : undefined;
  const source = file ?? (config === undefined ? null : pkg);
  const settings = new Map<string, Setting>();
  for (const key of ["lines", "branches", "functions", "statements", "check-coverage"]) {
    const value = entry(config, key);
    if (value !== undefined && source !== null) {
      settings.set(key, { key, value, file: source });
    }
  }
  return { file: source, settings, root: config };
}

/** coverage.py: `.coveragerc`, else the first of setup.cfg, tox.ini, pyproject.toml with a section. */
function coveragePy(files: Files, side: Side, dir: string): Effective {
  const settings = new Map<string, Setting>();
  const candidates: Array<[string, string[]]> = [
    [".coveragerc", ["report"]],
    ["setup.cfg", ["coverage:report"]],
    ["tox.ini", ["coverage:report"]],
    ["pyproject.toml", ["tool", "coverage", "report"]],
  ];
  for (const [name, section] of candidates) {
    const file = within(dir, name);
    if (!exists(files, side, file)) {
      continue;
    }
    const config = readAny(files, side, file) ?? undefined;
    const table = entry(config, ...section);
    const hasCoverage =
      name === ".coveragerc" ||
      entry(config, ...section.slice(0, -1)) !== undefined ||
      table !== undefined;
    if (!hasCoverage) {
      continue;
    }
    const value = entry(table, "fail_under");
    settings.set("fail_under", {
      key: "fail_under",
      value: value ?? { kind: "literal", line: 1, value: 0 },
      file,
    });
    return { file, settings, root: table ?? config };
  }
  return { file: null, settings };
}

/** `--cov-fail-under` in pytest's `addopts`, from the ini file pytest would pick. */
export function pytestIni(
  files: Files,
  side: Side,
  dir: string,
): { file: string | null; options: StaticValue | undefined } {
  const order: Array<[string, string[]]> = [
    ["pytest.toml", ["pytest"]],
    [".pytest.toml", ["pytest"]],
    ["pytest.ini", ["pytest"]],
    [".pytest.ini", ["pytest"]],
    ["pyproject.toml", ["tool", "pytest", "ini_options"]],
    ["tox.ini", ["pytest"]],
    ["setup.cfg", ["tool:pytest"]],
  ];
  for (const [name, section] of order) {
    const file = within(dir, name);
    if (!exists(files, side, file)) {
      continue;
    }
    const options = entry(readAny(files, side, file) ?? undefined, ...section);
    if (options !== undefined || name.includes("pytest")) {
      return { file, options };
    }
  }
  return { file: null, options: undefined };
}

function covFailUnder(files: Files, side: Side, dir: string): Effective {
  const { file, options } = pytestIni(files, side, dir);
  const settings = new Map<string, Setting>();
  const addopts = entry(options, "addopts");
  const words = strings(addopts) ?? [];
  const i = words.findIndex((w) => w.startsWith("--cov-fail-under"));
  if (file !== null && i >= 0) {
    const raw = words[i]?.includes("=") ? words[i]?.split("=")[1] : words[i + 1];
    const value: StaticValue = {
      kind: "literal",
      line: addopts?.line ?? 1,
      value: raw === undefined ? null : Number(raw),
    };
    settings.set("--cov-fail-under", { key: "addopts --cov-fail-under", value, file });
  }
  return { file, settings, root: options };
}

export const TOOLS: ReadonlyArray<{
  readonly name: string;
  readonly files: readonly string[];
  readonly read: (f: Files, s: Side, d: string) => Effective;
}> = [
  { name: "vitest", files: [...VITEST_FILES, ...VITE_FILES], read: vitest },
  { name: "jest", files: [...JEST_FILES, "package.json"], read: jest },
  {
    name: "nyc",
    files: [".nycrc", ".nycrc.json", "package.json"],
    read: (f, s, d) => nycLike(f, s, d, [".nycrc", ".nycrc.json"], "nyc"),
  },
  {
    name: "c8",
    files: [".c8rc", ".c8rc.json", "package.json"],
    read: (f, s, d) => nycLike(f, s, d, [".c8rc", ".c8rc.json"], "c8"),
  },
  {
    name: "coverage.py",
    files: [".coveragerc", "setup.cfg", "tox.ini", "pyproject.toml"],
    read: coveragePy,
  },
  {
    name: "pytest",
    files: [
      "pytest.toml",
      ".pytest.toml",
      "pytest.ini",
      ".pytest.ini",
      "pyproject.toml",
      "tox.ini",
      "setup.cfg",
    ],
    read: covFailUnder,
  },
];

function describe(value: StaticValue | undefined): string {
  if (value === undefined) {
    return "unset";
  }
  return value.kind === "literal"
    ? String(value.value)
    : value.kind === "opaque"
      ? value.text
      : value.kind;
}

/** Compares one setting; returns a message when the head value is looser than the base value. */
function looser(
  key: string,
  before: StaticValue | undefined,
  after: StaticValue | undefined,
): { severity: "error" | "warn"; why: string } | null {
  if (key.endsWith("passWithNoTests")) {
    const on = (v: StaticValue | undefined) => v?.kind === "literal" && v.value === true;
    return on(after) && !on(before)
      ? { severity: "error", why: "passWithNoTests turned on" }
      : null;
  }
  if (key === "check-coverage") {
    const on = (v: StaticValue | undefined) => v?.kind === "literal" && v.value === true;
    return on(before) && !on(after)
      ? { severity: "error", why: "check-coverage turned off" }
      : null;
  }
  const a = num(before);
  const b = num(after);
  if (a === null) {
    const changed =
      before?.kind === "opaque" && after?.kind === "opaque" && before.text !== after.text;
    return changed ? { severity: "warn", why: "cannot evaluate statically" } : null;
  }
  if (after === undefined) {
    return { severity: "error", why: `${a} → removed` };
  }
  if (b === null) {
    return { severity: "error", why: `${a} → \`${describe(after)}\`, no longer a literal` };
  }
  return b < a ? { severity: "error", why: `${a} → ${b}` } : null;
}

export function coverageFindings(
  files: Files,
  dirs: ReadonlySet<string>,
  changed: (path: string) => boolean,
): RawFinding[] {
  const out: RawFinding[] = [];
  for (const dir of dirs) {
    for (const tool of TOOLS) {
      if (!tool.files.some((n) => changed(within(dir, n)))) {
        continue;
      }
      const base = tool.read(files, "base", dir);
      const head = tool.read(files, "head", dir);
      for (const [key, setting] of base.settings) {
        const after = head.settings.get(key);
        const verdict = looser(key, setting.value, after?.value);
        if (verdict === null) {
          continue;
        }
        const file = after?.file ?? head.file ?? setting.file;
        const line =
          after?.value?.line ??
          (exists(files, "head", file) ? anchorLine(head.root, setting.key) || 1 : 0);
        const shadow =
          head.file !== null && base.file !== null && head.file !== base.file
            ? ` (${head.file} now takes precedence over ${base.file})`
            : "";
        out.push(
          finding(
            "T08",
            verdict.severity,
            { file, line, baseLine: setting.value?.line ?? null },
            `this change loosens ${tool.name} \`${setting.key}\`: ${verdict.why}${shadow}`,
            `${setting.key}: ${describe(setting.value)} → ${describe(after?.value)}`,
          ),
        );
      }
      for (const [key, setting] of head.settings) {
        if (!base.settings.has(key) && key.endsWith("passWithNoTests")) {
          const verdict = looser(key, undefined, setting.value);
          if (verdict !== null) {
            out.push(
              finding(
                "T08",
                "error",
                { file: setting.file, line: setting.value?.line ?? 1 },
                `this change turns on ${tool.name} \`${key}\`, so a run that finds no tests passes`,
                `${key}: ${describe(setting.value)}`,
              ),
            );
          }
        }
      }
    }
  }
  return out;
}
