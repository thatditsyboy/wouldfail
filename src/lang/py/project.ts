/**
 * Python project facts read from files only (nothing executed): the package root (02 §2.2.3),
 * the pytest detection signals (PRD FR-07, TC-SCP-022) and pytest's `pythonpath` ini setting
 * (02 §2.6, used by the import graph). All paths are POSIX and relative to the repo root.
 */
import { parseToml } from "../../config/toml.ts";

/** Reads a repo-relative file, or null when it is missing or unreadable. */
export type ReadFile = (rel: string) => Buffer | null;

const ROOT_MARKERS = ["pyproject.toml", "pytest.ini", "setup.cfg", "tox.ini"] as const;

function dirOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

function join(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/**
 * Nearest directory at or above `file` holding `pyproject.toml`, `pytest.ini`, `setup.cfg` or
 * `tox.ini`, or the repo root's `conftest.py`; the repo root (`""`) when none does (TC-SCP-025).
 */
export function pythonPackageRoot(file: string, exists: (rel: string) => boolean): string {
  let dir = dirOf(file);
  for (;;) {
    if (ROOT_MARKERS.some((m) => exists(join(dir, m)))) {
      return dir;
    }
    if (dir === "") {
      return "";
    }
    dir = dirOf(dir);
  }
}

// ---- tiny INI reader (pytest.ini, tox.ini, setup.cfg) ------------------------------------

/** Section → key → raw value, with pytest's continuation lines joined by newlines. */
export function parseIni(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  let key: string | null = null;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    if (/^\s*[#;]/.test(raw) || raw.trim() === "") {
      continue;
    }
    const header = /^\[([^\]]+)\]\s*$/.exec(raw);
    if (header !== null) {
      current = new Map();
      sections.set((header[1] ?? "").trim(), current);
      key = null;
    } else if (/^\s/.test(raw) && current !== null && key !== null) {
      current.set(key, `${current.get(key) ?? ""}\n${raw.trim()}`);
    } else if (current !== null) {
      const eq = /^([^=:]+)[=:](.*)$/.exec(raw);
      if (eq !== null) {
        key = (eq[1] ?? "").trim();
        current.set(key, (eq[2] ?? "").trim());
      }
    }
  }
  return sections;
}

function toml(read: ReadFile, rel: string): Record<string, unknown> | null {
  const bytes = read(rel);
  const doc = bytes === null ? null : parseToml(bytes.toString("utf8"));
  return doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>) : null;
}

function table(doc: unknown, ...path: string[]): Record<string, unknown> | null {
  let node: unknown = doc;
  for (const key of path) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key)) {
      return null;
    }
    node = (node as Record<string, unknown>)[key];
  }
  return typeof node === "object" && node !== null && !Array.isArray(node)
    ? (node as Record<string, unknown>)
    : null;
}

export interface PytestConfig {
  /** The file pytest would read its settings from, or null. */
  readonly file: string | null;
  /** `pythonpath` entries, relative to the package root. */
  readonly pythonpath: readonly string[];
}

function words(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string");
  }
  return typeof value === "string" ? value.split(/\s+/).filter((w) => w !== "") : [];
}

/**
 * The ini file pytest picks in a package root (first match wins, as in pytest's rootdir rules):
 * `pytest.toml` / `.pytest.toml` (pytest 9), `pytest.ini` / `.pytest.ini`, `pyproject.toml` with
 * `[tool.pytest.ini_options]` (or `[tool.pytest]`), `tox.ini` with `[pytest]`, `setup.cfg` with
 * `[tool:pytest]`.
 */
export function readPytestConfig(root: string, read: ReadFile): PytestConfig {
  for (const name of ["pytest.toml", ".pytest.toml"]) {
    const doc = toml(read, join(root, name));
    const t = table(doc, "pytest");
    if (doc !== null) {
      return { file: join(root, name), pythonpath: words(t?.["pythonpath"]) };
    }
  }
  for (const name of ["pytest.ini", ".pytest.ini"]) {
    const bytes = read(join(root, name));
    if (bytes !== null) {
      const section = parseIni(bytes.toString("utf8")).get("pytest");
      return { file: join(root, name), pythonpath: words(section?.get("pythonpath")) };
    }
  }
  const pyproject = toml(read, join(root, "pyproject.toml"));
  const options =
    table(pyproject, "tool", "pytest", "ini_options") ?? table(pyproject, "tool", "pytest");
  if (options !== null) {
    return { file: join(root, "pyproject.toml"), pythonpath: words(options["pythonpath"]) };
  }
  for (const [name, section] of [
    ["tox.ini", "pytest"],
    ["setup.cfg", "tool:pytest"],
  ] as const) {
    const bytes = read(join(root, name));
    const found = bytes === null ? undefined : parseIni(bytes.toString("utf8")).get(section);
    if (found !== undefined) {
      return { file: join(root, name), pythonpath: words(found.get("pythonpath")) };
    }
  }
  return { file: null, pythonpath: [] };
}

// ---- detection signals (TC-SCP-022) -------------------------------------------------------

export type PytestSignal = "ini-options" | "pytest-ini" | "conftest" | "deps" | "importable";

const PYTEST_REQ = /(^|[\s"',[])pytest(\s*([<>=!~;[,"']|$)|$)/m;

function mentionsPytest(text: string): boolean {
  return text.split(/\r\n|\r|\n/).some((line) => PYTEST_REQ.test(line.replace(/#.*$/, "")));
}

function depsMention(root: string, read: ReadFile, listed: readonly string[]): boolean {
  const reqDir = join(root, "requirements");
  const reqs = listed.filter(
    (f) =>
      (dirOf(f) === root && /requirements[^/]*\.(txt|in)$/.test(f)) ||
      (dirOf(f) === reqDir && /\.(txt|in)$/.test(f)),
  );
  for (const file of [
    ...reqs,
    join(root, "Pipfile"),
    join(root, "setup.cfg"),
    join(root, "tox.ini"),
  ]) {
    const bytes = read(file);
    if (bytes !== null && mentionsPytest(bytes.toString("utf8"))) {
      return true;
    }
  }
  const pyproject = toml(read, join(root, "pyproject.toml"));
  if (pyproject === null) {
    return false;
  }
  const lists: unknown[] = [
    table(pyproject, "project")?.["dependencies"],
    ...Object.values(table(pyproject, "project", "optional-dependencies") ?? {}),
    ...Object.values(table(pyproject, "dependency-groups") ?? {}),
  ];
  const poetry = table(pyproject, "tool", "poetry");
  const poetryTables = [
    table(poetry, "dependencies"),
    table(poetry, "dev-dependencies"),
    ...Object.values(table(poetry, "group") ?? {}).map((g) => table(g, "dependencies")),
  ];
  return (
    lists.some((l) => words(l).some((d) => mentionsPytest(d))) ||
    poetryTables.some((t) => t !== null && Object.hasOwn(t, "pytest"))
  );
}

/**
 * Every pytest signal present for a package root. `listed` holds the repo's file list (so
 * `requirements*.txt` names need no directory walk); `importable` comes from the env probe.
 */
export function pytestSignals(
  root: string,
  read: ReadFile,
  listed: readonly string[],
  importable: boolean,
): PytestSignal[] {
  const signals: PytestSignal[] = [];
  const pyproject = toml(read, join(root, "pyproject.toml"));
  if (table(pyproject, "tool", "pytest", "ini_options") !== null) {
    signals.push("ini-options");
  }
  if (read(join(root, "pytest.ini")) !== null) {
    signals.push("pytest-ini");
  }
  if (read(join(root, "conftest.py")) !== null) {
    signals.push("conftest");
  }
  if (depsMention(root, read, listed)) {
    signals.push("deps");
  }
  if (importable) {
    signals.push("importable");
  }
  return signals;
}
