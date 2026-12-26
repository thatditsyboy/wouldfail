/**
 * Babel 8 parsing (ADR-03, spike S13, PLAN §3.6.12 P2-W3). Plugin sets are tried in order and
 * the first that parses wins; mutants are validated with the same set.
 *  - `.ts .mts .cts`: typescript with legacy decorators (no jsx: `<number>x` casts must parse),
 *    then typescript with TC39 decorators. Both add `decoratorAutoAccessors` (`accessor x`),
 *    `deferredImportEvaluation` (`import defer`) and `sourcePhaseImports` (`import source`).
 *  - `.tsx`: the same with jsx.
 *  - `.js .jsx .mjs .cjs`: jsx, then jsx with TC39 decorators, then legacy decorators, then Flow
 *    (babel-jest projects), each with the import-phase plugins.
 * `strictMode` is off, so a legacy octal or `08` in a module parses as TypeScript and esbuild
 * parse it. `errorRecovery` is always off: a changed file that still does not parse is
 * cannot-measure (WF-E322), never a silent skip.
 */
import { type ParserOptions, parse } from "@babel/parser";
import type { File } from "@babel/types";

export type JsDialect = "ts" | "tsx" | "js";

export function dialectOf(path: string): JsDialect {
  if (/\.tsx$/i.test(path)) {
    return "tsx";
  }
  return /\.[cm]?ts$/i.test(path) ? "ts" : "js";
}

/** True for files where R3b's numeric-evidence rule and `undefined!` apply. */
export function isTypeScript(path: string): boolean {
  return dialectOf(path) !== "js";
}

type Plugins = NonNullable<ParserOptions["plugins"]>;

const PHASES: Plugins = ["deferredImportEvaluation", "sourcePhaseImports"];

function pluginSets(dialect: JsDialect): Plugins[] {
  if (dialect === "js") {
    return [
      ["jsx", ...PHASES],
      ["jsx", "decorators", "decoratorAutoAccessors", ...PHASES],
      ["jsx", "decorators-legacy", "decoratorAutoAccessors", ...PHASES],
      ["jsx", "flow", ...PHASES],
    ];
  }
  const jsx: Plugins = dialect === "tsx" ? ["jsx"] : [];
  return [
    ["typescript", ...jsx, "decorators-legacy", "decoratorAutoAccessors", ...PHASES],
    ["typescript", ...jsx, "decorators", "decoratorAutoAccessors", ...PHASES],
  ];
}

function optionsFor(path: string, plugins: Plugins): ParserOptions {
  const sourceType = /\.m[jt]s$/i.test(path)
    ? "module"
    : /\.c[jt]s$/i.test(path)
      ? "commonjs"
      : "unambiguous";
  return {
    sourceType,
    plugins,
    errorRecovery: false,
    attachComment: false,
    strictMode: false,
    // Babel rejects the option with `commonjs`, which allows top-level `return` already.
    ...(sourceType === "unambiguous" ? { allowAwaitOutsideFunction: true } : {}),
  };
}

export type ParseOutcome =
  | { readonly kind: "ok"; readonly ast: File; readonly options: ParserOptions }
  | { readonly kind: "error"; readonly message: string };

function attempt(text: string, options: ParserOptions): File | string {
  try {
    return parse(text, options);
  } catch (error: unknown) {
    return error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
  }
}

/**
 * Parses decoded source text (BOM already removed). Never throws. On failure the message is the
 * first plugin set's, which is the one that describes the file's own dialect.
 */
export function parseJs(path: string, text: string): ParseOutcome {
  let first: string | null = null;
  for (const plugins of pluginSets(dialectOf(path))) {
    const options = optionsFor(path, plugins);
    const result = attempt(text, options);
    if (typeof result !== "string") {
      return { kind: "ok", ast: result, options };
    }
    first ??= result;
  }
  return { kind: "error", message: first ?? "parse error" };
}

/** Whether text parses with exactly these options (mutant validation, 02 §2.4.2 step 1). */
export function parsesWith(text: string, options: ParserOptions): boolean {
  return typeof attempt(text, options) !== "string";
}
