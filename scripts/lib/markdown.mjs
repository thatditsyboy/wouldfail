// Markdown helpers for scripts/check-readme.mjs: prose outside code and comments, paragraphs,
// sections, links and GitHub heading anchors. Plain ESM + JSDoc, no dependencies.

/** @typedef {{ line: number, text: string }} Block one paragraph or table row, 1-based first line */

export const LINK = /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/**
 * Lines outside fenced code blocks and HTML comments, with 1-based numbers. Fenced lines and
 * comment lines come back as empty strings so numbering stays intact.
 * @param {string} text
 * @returns {string[]}
 */
export function proseLines(text) {
  const out = [];
  let fence = false;
  let comment = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fence = !fence;
      out.push("");
      continue;
    }
    if (fence) {
      out.push("");
      continue;
    }
    let line = raw;
    if (comment) {
      const end = line.indexOf("-->");
      if (end === -1) {
        out.push("");
        continue;
      }
      comment = false;
      line = line.slice(end + 3);
    }
    line = line.replace(/<!--[\s\S]*?-->/g, "");
    const open = line.indexOf("<!--");
    if (open !== -1) {
      comment = true;
      line = line.slice(0, open);
    }
    out.push(line);
  }
  return out;
}

/**
 * Paragraphs of prose (blank-line separated); every table row is a paragraph of its own.
 * @param {string} text
 * @returns {Block[]}
 */
export function proseBlocks(text) {
  /** @type {Block[]} */
  const blocks = [];
  /** @type {Block | null} */
  let current = null;
  proseLines(text).forEach((line, i) => {
    if (line.trim() === "") {
      current = null;
    } else if (line.trimStart().startsWith("|")) {
      current = null;
      blocks.push({ line: i + 1, text: line });
    } else if (current === null) {
      current = { line: i + 1, text: line };
      blocks.push(current);
    } else {
      current.text += `\n${line}`;
    }
  });
  return blocks;
}

/**
 * The lines of one `## ` section, without its heading, and the line number of the heading.
 * @param {string} text
 * @param {string} heading
 * @returns {{ line: number, lines: string[] } | null}
 */
export function section(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start === -1) {
    return null;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return { line: start + 1, lines: end === -1 ? rest : rest.slice(0, end) };
}

/** @param {string} text */
export function stripLinkTargets(text) {
  return text.replace(LINK, (_m, label) => String(label));
}

/** @param {string} text */
export function links(text) {
  return [...text.matchAll(LINK)].map((m) => m[2] ?? "");
}

/**
 * GitHub heading anchors of a markdown file (duplicates get -1, -2, ...).
 * @param {string} text
 * @returns {Set<string>}
 */
export function anchors(text) {
  /** @type {Map<string, number>} */
  const seen = new Map();
  const out = new Set();
  let fence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    const m = fence ? null : /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (m === null) {
      continue;
    }
    const base = stripLinkTargets(m[1] ?? "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}
