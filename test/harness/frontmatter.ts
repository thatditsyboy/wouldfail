/**
 * A strict reader for the YAML frontmatter subset our SKILL.md files use: `key: value` scalars
 * (plain or double-quoted) and one level of nested `key:` maps of string scalars. Anything else
 * (lists, multi-line scalars, anchors, tabs) is an error, so a file that only a full YAML parser
 * would accept fails here instead of passing by accident.
 */
export type FrontmatterValue = string | Readonly<Record<string, string>>;

export interface Frontmatter {
  readonly fields: Readonly<Record<string, FrontmatterValue>>;
  readonly body: string;
}

const KEY_LINE = /^([a-z][a-z0-9_-]*):(?: (.*))?$/;
const NESTED_LINE = /^ {2}([a-z][a-z0-9_-]*): (.+)$/;

function scalar(raw: string, where: string): string {
  const text = raw.trim();
  if (text.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(text)) {
      throw new Error(`${where}: unterminated or malformed double-quoted string`);
    }
    return JSON.parse(text) as string;
  }
  if (text === "" || /^[[{&*!|>'%@`]/.test(text) || / #|: /.test(text)) {
    throw new Error(`${where}: unsupported YAML scalar ${JSON.stringify(text)}`);
  }
  return text;
}

export function parseFrontmatter(source: string): Frontmatter {
  const lines = source.split("\n");
  if (lines[0] !== "---") {
    throw new Error("the first line must be ---");
  }
  const end = lines.indexOf("---", 1);
  if (end === -1) {
    throw new Error("no closing ---");
  }
  const fields: Record<string, FrontmatterValue> = {};
  let open: { key: string; map: Record<string, string> } | null = null;
  for (const [index, line] of lines.slice(1, end).entries()) {
    const where = `frontmatter line ${index + 2}`;
    const nested = NESTED_LINE.exec(line);
    if (nested !== null && open !== null) {
      open.map[nested[1] as string] = scalar(nested[2] as string, where);
      continue;
    }
    const match = KEY_LINE.exec(line);
    if (match === null) {
      throw new Error(`${where}: not a supported line: ${JSON.stringify(line)}`);
    }
    const key = match[1] as string;
    if (key in fields) {
      throw new Error(`${where}: duplicate key ${key}`);
    }
    if (match[2] === undefined) {
      open = { key, map: {} };
      fields[key] = open.map;
    } else {
      open = null;
      fields[key] = scalar(match[2], where);
    }
  }
  return { fields, body: lines.slice(end + 1).join("\n") };
}

export function stringField(fm: Frontmatter, key: string): string | undefined {
  const value = fm.fields[key];
  return typeof value === "string" ? value : undefined;
}
