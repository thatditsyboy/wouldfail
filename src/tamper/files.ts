/**
 * Per-file access for the rules: decoded base and head text, line diffs and facts, each computed
 * once. Facts for JS/TS come from lang/js (Babel); Python facts come from the helper in one batch
 * per run, through the {@link PythonFactsPort}.
 */
import { EMPTY_FACTS, type FactsResult, type FileFacts } from "../core/test-facts.ts";
import { jsFacts } from "../lang/js/facts.ts";
import { diffLines, type LineDiff } from "./line-diff.ts";
import type { ChangedFile, TamperInput } from "./types.ts";

export type Lang = "js" | "py";

const JS_EXT = /\.(?:[cm]?[jt]sx?)$/;

export function langOf(path: string): Lang | null {
  if (JS_EXT.test(path)) {
    return "js";
  }
  return path.endsWith(".py") ? "py" : null;
}

/**
 * Decoded the way Node reads a module: invalid UTF-8 bytes become U+FFFD and the text still
 * parses, so a Latin-1 comment never blinds the rules (ruling 2026-12-22). Python facts come from
 * the helper, which honours PEP 263 and the BOM as the interpreter does.
 */
const UTF8 = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

/** The text without a BOM, or null when the bytes are binary (a NUL in the first 8000). */
export function decode(bytes: Buffer | null): string | null {
  if (bytes === null || bytes.subarray(0, 8000).includes(0)) {
    return null;
  }
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

type Side = "base" | "head";

export class Files {
  readonly #input: TamperInput;
  readonly #text = new Map<string, string | null>();
  readonly #facts = new Map<string, FactsResult | null>();
  readonly #diffs = new Map<string, LineDiff>();
  readonly #skipped = new Map<string, { reason: string; detail: string }>();
  readonly #skippedBase = new Map<string, { reason: string; detail: string }>();
  #headList: ReadonlySet<string> | null = null;
  #baseList: ReadonlySet<string> | null = null;

  constructor(input: TamperInput) {
    this.#input = input;
  }

  get input(): TamperInput {
    return this.#input;
  }

  /** Every path at head. */
  headPaths(): ReadonlySet<string> {
    this.#headList ??= new Set(this.#input.source.listHead());
    return this.#headList;
  }

  existsAtHead(path: string): boolean {
    return this.headPaths().has(path);
  }

  /** Every path at the base ref. */
  basePaths(): ReadonlySet<string> {
    this.#baseList ??= new Set(this.#input.source.listBase());
    return this.#baseList;
  }

  bytes(side: Side, path: string): Buffer | null {
    return side === "base" ? this.#input.source.readBase(path) : this.#input.source.readHead(path);
  }

  text(side: Side, path: string): string | null {
    const key = `${side}\0${path}`;
    if (!this.#text.has(key)) {
      this.#text.set(key, decode(this.bytes(side, path)));
    }
    return this.#text.get(key) ?? null;
  }

  /** Base path of a changed file (the old path of a rename), or null when it is new. */
  basePath(file: ChangedFile): string | null {
    return file.status === "added" ? null : (file.oldPath ?? file.path);
  }

  diff(file: ChangedFile): LineDiff {
    const cached = this.#diffs.get(file.path);
    if (cached !== undefined) {
      return cached;
    }
    const base = this.basePath(file);
    const before = base === null ? "" : (this.text("base", base) ?? "");
    const after = file.status === "deleted" ? "" : (this.text("head", file.path) ?? "");
    const diff = diffLines(before, after);
    this.#diffs.set(file.path, diff);
    return diff;
  }

  /**
   * True when a modified file differs from its base only in layout: line endings, blank lines,
   * trailing whitespace, and spacing between tokens (TC-TMP-011). Python keeps its block
   * structure: indentation is compared by rank among the file's indent widths, so a uniform
   * re-indent is layout but moving a line out of a block is not.
   */
  layoutOnly(file: ChangedFile): boolean {
    const base = this.basePath(file);
    if (base === null || file.status === "deleted") {
      return false;
    }
    const before = this.text("base", base);
    const after = this.text("head", file.path);
    if (before === null || after === null) {
      return false;
    }
    const python = file.path.endsWith(".py");
    return layout(before, python) === layout(after, python);
  }

  /** Python facts for every listed version, in one helper call. */
  prefetchPython(wanted: ReadonlyArray<{ readonly side: Side; readonly path: string }>): void {
    const port = this.#input.python;
    const missing = wanted.filter((w) => !this.#facts.has(`${w.side}\0${w.path}`));
    const files = missing
      .map((w) => ({
        key: `${w.side}\0${w.path}`,
        name: w.path,
        bytes: this.bytes(w.side, w.path),
      }))
      .filter((f): f is { key: string; name: string; bytes: Buffer } => f.bytes !== null);
    for (const w of missing) {
      this.#facts.set(`${w.side}\0${w.path}`, null);
    }
    if (port === null || files.length === 0) {
      for (const f of files) {
        this.#facts.set(f.key, {
          kind: "skipped",
          reason: "unavailable",
          detail: "no Python interpreter",
        });
      }
      return;
    }
    for (const [key, result] of port.facts(files)) {
      this.#facts.set(key, result);
    }
  }

  /** Facts of one version of a file; null when the file does not exist on that side. */
  facts(side: Side, path: string): FactsResult | null {
    const key = `${side}\0${path}`;
    if (this.#facts.has(key)) {
      return this.#facts.get(key) ?? null;
    }
    const lang = langOf(path);
    if (lang === "py") {
      this.prefetchPython([{ side, path }]);
      return this.#facts.get(key) ?? null;
    }
    const bytes = this.bytes(side, path);
    let result: FactsResult | null = null;
    if (bytes !== null && lang === "js") {
      const text = this.text(side, path);
      result =
        text === null
          ? { kind: "skipped", reason: "encoding", detail: "not UTF-8 text" }
          : jsFacts(path, text);
    }
    this.#facts.set(key, result);
    return result;
  }

  /** Facts, or empty facts plus a recorded `skipped` entry when the file could not be read. */
  factsOrEmpty(side: Side, path: string): FileFacts {
    const result = this.facts(side, path);
    if (result?.kind === "skipped") {
      // Base too: a rule that compares with base saw nothing there (ruling 2026-12-22).
      (side === "head" ? this.#skipped : this.#skippedBase).set(path, {
        reason: result.reason,
        detail: result.detail,
      });
    }
    return result?.kind === "ok" ? result.facts : EMPTY_FACTS;
  }

  /** Changed files the rules could not read, for `skipped[]` (03 §3.1). */
  skipped(): ReadonlyMap<string, { reason: string; detail: string }> {
    return this.#skipped;
  }

  /** Base versions of changed files the rules could not read. */
  skippedBase(): ReadonlyMap<string, { reason: string; detail: string }> {
    return this.#skippedBase;
  }
}

/** A file's tokens with layout removed (Python: plus the rank of each line's indentation). */
function layout(text: string, python: boolean): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  const widths = python
    ? [...new Set(lines.map((l) => l.length - l.trimStart().length))].sort((a, b) => a - b)
    : [];
  return lines
    .map((l) => {
      const body = l.trim().split(/\s+/).join(" ");
      return python ? `${widths.indexOf(l.length - l.trimStart().length)}|${body}` : body;
    })
    .join(python ? "\n" : " ");
}
