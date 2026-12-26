// TC-TMP-011: a reformat-only change is silent for every rule. Property: take any tamper
// fixture's final tree as the base and a token-preserving reformat of its code files as the
// head; the engine reports nothing. prettier and black are not dependencies (PR5-14), so the
// reformatter here only moves whitespace between tokens: CRLF line endings, doubled indentation,
// and blank lines after block openers and statement ends. Files with multi-line string literals
// get CRLF only, since the other transforms would change the string's content.
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  loadFixtureSpec,
} from "../harness/fixture-repo.ts";
import { brief, cleanupTamper, pythonFacts, tamperOf } from "../harness/tamper.ts";

const ROOT = fileURLToPath(new URL("../fixtures/tamper/", import.meta.url));

function fixtures(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const full = join(dir, name);
      if (!statSync(full).isDirectory()) {
        return [];
      }
      return readdirSync(full).includes("scenario.json") ? [relative(ROOT, full)] : fixtures(full);
    });
}

const CODE = /\.(?:[cm]?[jt]sx?|py)$/;

/** The fixture's head as one tree (base overlaid with head, deletes and renames applied). */
function finalTree(name: string): Record<string, string> | null {
  const { spec } = loadFixtureSpec(join(ROOT, name));
  if (spec.worktree !== undefined || spec.untracked !== undefined || spec.setup !== undefined) {
    return null;
  }
  const tree: Record<string, string> = {};
  for (const [path, entry] of Object.entries({ ...spec.base, ...(spec.head ?? {}) })) {
    if (typeof entry === "string") {
      tree[path] = entry;
    } else if (Buffer.isBuffer(entry)) {
      tree[path] = entry.toString("utf8");
    } else {
      return null;
    }
  }
  for (const path of spec.headDeletes ?? []) {
    delete tree[path];
  }
  for (const [from, to] of Object.entries(spec.headRenames ?? {})) {
    if (tree[from] !== undefined) {
      tree[to] = tree[from];
      delete tree[from];
    }
  }
  return tree;
}

interface Style {
  readonly crlf: boolean;
  readonly indent: boolean;
  readonly blank: boolean;
}

function multilineStrings(path: string, text: string): boolean {
  return path.endsWith(".py") ? /"""|'''/.test(text) : text.includes("`");
}

function reformat(path: string, text: string, style: Style): string {
  let lines = text.split("\n");
  if (!multilineStrings(path, text)) {
    if (style.indent) {
      lines = lines.map((l) => l.replace(/^ +/, (s) => s + s));
    }
    if (style.blank) {
      const opener = path.endsWith(".py") ? /:\s*$/ : /[{;]\s*$/;
      lines = lines.flatMap((l) => (opener.test(l) ? [l, ""] : [l]));
    }
  }
  const out = lines.join("\n");
  return style.crlf ? out.replace(/\n/g, "\r\n") : out;
}

const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
  cleanupTamper();
});

describe("TC-TMP-011 reformat-only is silent for every rule", () => {
  const python = pythonFacts() !== null;
  const names = fixtures(ROOT).filter((n) => python || !n.includes("/py/"));
  const trees = new Map(names.map((n) => [n, finalTree(n)] as const));
  const usable = names.filter((n) => {
    const tree = trees.get(n);
    return tree !== null && tree !== undefined && Object.keys(tree).some((p) => CODE.test(p));
  });

  it("has fixtures to reformat", () => {
    expect(usable.length).toBeGreaterThan(100);
  });

  it("no finding after a whitespace-only reformat", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...usable),
        fc.record({ crlf: fc.boolean(), indent: fc.boolean(), blank: fc.boolean() }),
        (name, style) => {
          fc.pre(style.crlf || style.indent || style.blank);
          const base = trees.get(name) ?? {};
          const head: Record<string, string> = {};
          for (const [path, text] of Object.entries(base)) {
            if (CODE.test(path)) {
              head[path] = reformat(path, text, style);
            }
          }
          const repo = createFixtureRepo({ base: base as FileTree, head });
          repos.push(repo);
          const findings = brief(tamperOf(repo).result.findings);
          expect(findings, `${name} ${JSON.stringify(style)}`).toEqual([]);
        },
      ),
      { numRuns: 40, seed: 20261211 },
    );
  }, 240_000);
});
