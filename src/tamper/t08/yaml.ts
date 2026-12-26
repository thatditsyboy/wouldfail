/**
 * A small YAML reader for GitHub workflow files, action metadata and `pnpm-workspace.yaml`
 * (T08). Block mappings and sequences, plain and quoted scalars, `|`/`>` block scalars, flow
 * sequences and mappings of scalars, comments. Anchors, aliases, tags and multi-document files
 * are not followed: their nodes read as plain text, which the rules compare as text. Every node
 * keeps its 1-based line, so findings point at the changed key. Nothing is executed.
 */

import { rawLines } from "../line-diff.ts";

export type YamlNode =
  | { readonly kind: "map"; readonly line: number; readonly entries: ReadonlyMap<string, YamlNode> }
  | { readonly kind: "seq"; readonly line: number; readonly items: readonly YamlNode[] }
  | { readonly kind: "scalar"; readonly line: number; readonly value: string };

interface Line {
  readonly no: number;
  readonly indent: number;
  readonly text: string;
}

const MAX_DEPTH = 64;

function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (c === quote) {
        quote = null;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(text[i - 1] ?? ""))) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

function unquote(text: string): string {
  const t = text.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) {
    return t[0] === "'"
      ? t.slice(1, -1).replace(/''/g, "'")
      : t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return t;
}

function splitFlow(inner: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (const c of inner) {
    if (quote !== null) {
      quote = c === quote ? null : quote;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "[" || c === "{") {
      depth++;
    } else if (c === "]" || c === "}") {
      depth--;
    } else if (c === "," && depth === 0) {
      out.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  if (current.trim() !== "") {
    out.push(current);
  }
  return out;
}

function flowOrScalar(text: string, line: number): YamlNode {
  const t = text.trim();
  if (t.startsWith("[") && t.endsWith("]")) {
    return {
      kind: "seq",
      line,
      items: splitFlow(t.slice(1, -1)).map((p) => flowOrScalar(p, line)),
    };
  }
  if (t.startsWith("{") && t.endsWith("}")) {
    const entries = new Map<string, YamlNode>();
    for (const part of splitFlow(t.slice(1, -1))) {
      const colon = part.indexOf(":");
      if (colon > 0) {
        entries.set(unquote(part.slice(0, colon)), flowOrScalar(part.slice(colon + 1), line));
      }
    }
    return { kind: "map", line, entries };
  }
  return { kind: "scalar", line, value: unquote(t) };
}

/** `key: value` → [key, value]; the colon must be followed by a space or the end. */
function keyValue(text: string): [string, string] | null {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      quote = c === quote ? null : quote;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (
      c === ":" &&
      (i + 1 === text.length || text[i + 1] === " " || text[i + 1] === "\t")
    ) {
      return [unquote(text.slice(0, i)), text.slice(i + 1).trim()];
    }
  }
  return null;
}

class Reader {
  readonly lines: Line[];
  pos = 0;

  constructor(lines: Line[]) {
    this.lines = lines;
  }

  peek(): Line | undefined {
    return this.lines[this.pos];
  }

  block(indent: number, depth: number): YamlNode | null {
    const first = this.peek();
    if (first === undefined || first.indent < indent || depth > MAX_DEPTH) {
      return null;
    }
    return first.text.startsWith("- ") || first.text === "-"
      ? this.seq(first.indent, depth)
      : this.map(first.indent, depth);
  }

  blockScalar(parentIndent: number, folded: boolean): string {
    const out: string[] = [];
    while (this.pos < this.lines.length && (this.lines[this.pos] as Line).indent > parentIndent) {
      out.push((this.lines[this.pos] as Line).text);
      this.pos++;
    }
    return out.join(folded ? " " : "\n");
  }

  value(rest: string, line: Line, depth: number): YamlNode {
    if (rest === "|" || rest === ">" || /^[|>][+-]?\d*$/.test(rest)) {
      return {
        kind: "scalar",
        line: line.no,
        value: this.blockScalar(line.indent, rest.startsWith(">")),
      };
    }
    if (rest !== "") {
      return flowOrScalar(rest, line.no);
    }
    const next = this.peek();
    if (
      next !== undefined &&
      (next.indent > line.indent || (next.indent === line.indent && next.text.startsWith("- ")))
    ) {
      // A block value keeps the line of its key, so findings point at `key:`.
      const inner = this.block(next.indent, depth + 1);
      return inner === null
        ? { kind: "scalar", line: line.no, value: "" }
        : { ...inner, line: line.no };
    }
    return { kind: "scalar", line: line.no, value: "" };
  }

  map(indent: number, depth: number): YamlNode {
    const entries = new Map<string, YamlNode>();
    const start = this.peek()?.no ?? 0;
    for (
      let line = this.peek();
      line !== undefined && line.indent === indent && !line.text.startsWith("- ");
      line = this.peek()
    ) {
      this.pos++;
      const kv = keyValue(line.text);
      if (kv !== null) {
        entries.set(kv[0], this.value(kv[1], line, depth));
      }
    }
    return { kind: "map", line: start, entries };
  }

  seq(indent: number, depth: number): YamlNode {
    const items: YamlNode[] = [];
    const start = this.peek()?.no ?? 0;
    for (
      let line = this.peek();
      line !== undefined &&
      line.indent === indent &&
      (line.text.startsWith("- ") || line.text === "-");
      line = this.peek()
    ) {
      const rest = line.text.slice(1).trimStart();
      const inner = indent + (line.text.length - rest.length);
      if (
        rest !== "" &&
        keyValue(rest) !== null &&
        !rest.startsWith("[") &&
        !rest.startsWith("{")
      ) {
        // `- key: value` opens a mapping at the item's indent.
        (this.lines as Line[])[this.pos] = { no: line.no, indent: inner, text: rest };
        items.push(this.map(inner, depth + 1));
      } else {
        this.pos++;
        items.push(this.value(rest, { ...line, indent }, depth));
      }
    }
    return { kind: "seq", line: start, items };
  }
}

/** Parses YAML text; never throws. An empty or unreadable document is an empty map. */
export function parseYaml(text: string): YamlNode {
  const lines: Line[] = [];
  for (const [i, raw] of rawLines(text.replace(/\r\n?/g, "\n")).slice(0, 50_000).entries()) {
    const body = stripComment(raw.replace(/\t/g, "  "));
    if (body.trim() === "" || body.trim() === "---" || body.trim() === "...") {
      continue;
    }
    lines.push({ no: i + 1, indent: body.length - body.trimStart().length, text: body.trim() });
  }
  const reader = new Reader(lines);
  return reader.block(0, 0) ?? { kind: "map", line: 1, entries: new Map() };
}

export function child(node: YamlNode | undefined, key: string): YamlNode | undefined {
  return node?.kind === "map" ? node.entries.get(key) : undefined;
}

export function scalar(node: YamlNode | undefined): string | null {
  return node?.kind === "scalar" ? node.value : null;
}

/** A canonical text form of a node, for "did this subtree change" comparisons. */
export function canonical(node: YamlNode | undefined): string {
  if (node === undefined) {
    return "";
  }
  if (node.kind === "scalar") {
    return JSON.stringify(node.value);
  }
  if (node.kind === "seq") {
    return `[${node.items.map(canonical).join(",")}]`;
  }
  return `{${[...node.entries].map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}
