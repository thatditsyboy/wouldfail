/**
 * GFM parsing for the SEC-10 / SEC-74 / Q17 assertions: render, parse as GitHub-flavoured
 * markdown (micromark with the GFM extensions, the reference implementation of the spec GitHub
 * follows), then inspect the tree. Test-only; never bundled.
 */
import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

export function parseGfm(markdown: string): Root {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

export function walk(node: Nodes, visit: (node: Nodes, parents: readonly Nodes[]) => void): void {
  const go = (current: Nodes, parents: readonly Nodes[]) => {
    visit(current, parents);
    if ("children" in current) {
      for (const child of current.children) {
        go(child as Nodes, [...parents, current]);
      }
    }
  };
  go(node, []);
}

/** GitHub turns these into notifications or cross-references when they are bare text. */
const MENTION = /(^|[^A-Za-z0-9`])@[A-Za-z0-9][A-Za-z0-9-]*/;
const REFERENCE = /(^|[^A-Za-z0-9&])(#[0-9]+|GH-[0-9]+|[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[0-9]+)\b/;

export interface GfmProblems {
  readonly html: string[];
  readonly links: string[];
  readonly images: number;
  readonly mentions: string[];
  readonly references: string[];
}

/**
 * Everything in a rendered comment that could act: HTML nodes not in `allowedHtml`, links whose
 * URL is not allowed, images, and bare mentions or cross-references in text nodes.
 */
export function activeNodes(
  markdown: string,
  allowedHtml: (value: string) => boolean,
  allowedUrl: (url: string) => boolean,
): GfmProblems {
  const out = {
    html: [] as string[],
    links: [] as string[],
    images: 0,
    mentions: [] as string[],
    references: [] as string[],
  };
  walk(parseGfm(markdown), (node) => {
    switch (node.type) {
      case "html":
        if (!allowedHtml(node.value)) {
          out.html.push(node.value);
        }
        break;
      case "link":
      case "definition":
        if (!allowedUrl(node.url)) {
          out.links.push(node.url);
        }
        break;
      case "image":
      case "imageReference":
        out.images += 1;
        break;
      case "linkReference":
        out.links.push(`[ref] ${node.identifier}`);
        break;
      case "text": {
        const mention = MENTION.exec(node.value);
        if (mention !== null) {
          out.mentions.push(node.value);
        }
        const reference = REFERENCE.exec(node.value);
        if (reference !== null) {
          out.references.push(node.value);
        }
        break;
      }
      default:
        break;
    }
  });
  return out;
}

export const noProblems: GfmProblems = {
  html: [],
  links: [],
  images: 0,
  mentions: [],
  references: [],
};

/** The inline code values of the first paragraph or table cell, in order. */
export function inlineCodes(markdown: string): string[] {
  const values: string[] = [];
  walk(parseGfm(markdown), (node) => {
    if (node.type === "inlineCode") {
      values.push(node.value);
    }
  });
  return values;
}
