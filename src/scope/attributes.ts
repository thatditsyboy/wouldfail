/**
 * Our own `.gitattributes` evaluation (R-WD1, PLAN §3.6.6). Scope-relevant attributes are read
 * from `.gitattributes` files of the BASE ref only, never from the head or the working tree, so a
 * change cannot move its own source out of scope. The head's attributes are evaluated the same
 * way only to report an attempt (a T08 finding).
 *
 * Semantics follow gitattributes(5) for what we need: per-directory files, later lines and deeper
 * files win, patterns without a slash match the basename at any depth below the file's directory,
 * patterns with a slash are anchored to it, `attr`/`attr=true` sets, `-attr`/`attr=false` unsets,
 * `!attr` resets, and `binary` is the macro for `-diff -merge -text`.
 * `$GIT_DIR/info/attributes` and user attribute files are ignored on purpose.
 */
import picomatch from "picomatch";

export type ScopeAttribute = "generated" | "vendored" | "binary";
export type AttributeMap = ReadonlyMap<string, ReadonlySet<ScopeAttribute>>;

interface Rule {
  readonly dir: string;
  readonly match: (path: string) => boolean;
  readonly set: ReadonlyMap<ScopeAttribute, boolean | null>;
}

const NAMES: Readonly<Record<string, ScopeAttribute>> = {
  "linguist-generated": "generated",
  "linguist-vendored": "vendored",
};

function assignment(token: string): Array<[ScopeAttribute, boolean | null]> {
  if (token === "binary" || token === "-diff" || token === "diff=false") {
    return [["binary", true]];
  }
  if (token === "diff" || token === "diff=true" || token === "!diff") {
    return [["binary", token === "!diff" ? null : false]];
  }
  const reset = token.startsWith("!");
  const unset = token.startsWith("-");
  const [name = "", value] = token.replace(/^[!-]/, "").split("=");
  const attr = NAMES[name];
  if (attr === undefined) {
    return [];
  }
  if (reset) {
    return [[attr, null]];
  }
  return [[attr, !unset && value !== "false"]];
}

function matcher(dir: string, pattern: string): ((path: string) => boolean) | null {
  if (pattern.length === 0 || pattern.endsWith("/") || pattern.startsWith("!")) {
    return null;
  }
  const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
  const glob = pattern.replace(/^\//, "");
  const test = picomatch(glob, { dot: true });
  const prefix = dir === "" ? "" : `${dir}/`;
  return (path) => {
    if (!path.startsWith(prefix)) {
      return false;
    }
    const rel = path.slice(prefix.length);
    return anchored ? test(rel) : test(rel.slice(rel.lastIndexOf("/") + 1));
  };
}

/** Parses one `.gitattributes` file located in `dir` (`""` for the root). */
export function parseAttributes(dir: string, text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const [pattern = "", ...tokens] = line.split(/\s+/);
    const match = matcher(dir, pattern);
    const set = new Map(tokens.flatMap(assignment));
    if (match !== null && set.size > 0) {
      rules.push({ dir, match, set });
    }
  }
  return rules;
}

/** The `.gitattributes` files that can apply to `paths`: the root and every ancestor directory. */
export function attributeFiles(paths: readonly string[]): string[] {
  const out = new Set<string>([".gitattributes"]);
  for (const path of paths) {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      out.add(`${parts.slice(0, i).join("/")}/.gitattributes`);
    }
  }
  return [...out].sort();
}

/** Evaluates `files` (path of a `.gitattributes` → its text) for each of `paths`. */
export function evaluateAttributes(
  files: ReadonlyMap<string, string>,
  paths: readonly string[],
): AttributeMap {
  const ordered = [...files.keys()].sort(
    (a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1),
  );
  const rules = ordered.flatMap((file) => {
    const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    return parseAttributes(dir, files.get(file) ?? "");
  });
  const out = new Map<string, Set<ScopeAttribute>>();
  for (const path of paths) {
    const state = new Map<ScopeAttribute, boolean | null>();
    for (const rule of rules) {
      if (rule.match(path)) {
        for (const [attr, value] of rule.set) {
          state.set(attr, value);
        }
      }
    }
    out.set(path, new Set([...state].filter(([, v]) => v === true).map(([k]) => k)));
  }
  return out;
}
