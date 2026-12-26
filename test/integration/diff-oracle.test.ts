// TC-DIF-019: the changed-line parser against a line-diff oracle on real repositories, with
// renames, type changes to symlinks, CRLF and names git C-quotes.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createFixtureRepo, type FileEntry } from "../harness/fixture-repo.ts";
import { scopeOf, skippedMap } from "../harness/scope.ts";

const branch = { range: "main...feature" } as const;

/** Files of unique lines; head keeps base order, so the line diff is unambiguous. */
const fileArb = fc.record({
  name: fc.constantFrom("a", "b", 'q"c', "d\\e", "t\tf", "s p"),
  size: fc.integer({ min: 0, max: 12 }),
  edits: fc.array(fc.tuple(fc.constantFrom("keep", "drop", "replace", "insert"), fc.boolean()), {
    maxLength: 14,
  }),
  crlf: fc.boolean(),
  rename: fc.boolean(),
  toSymlink: fc.boolean(),
});

describe("parser oracle", () => {
  it("TC-DIF-019 changed-line sets equal a line-diff oracle on materialised contents", () => {
    let counter = 0;
    fc.assert(
      fc.property(
        fc.uniqueArray(fileArb, { selector: (f) => f.name, minLength: 1, maxLength: 3 }),
        (specs) => {
          const base: Record<string, string> = {};
          const head: Record<string, FileEntry> = {};
          const renames: Record<string, string> = {};
          const symlinks: Record<string, boolean> = {};
          const expected = new Map<string, number[]>();
          for (const f of specs) {
            const lines = Array.from(
              { length: f.size },
              (_, i) => `export const ${f.name}${i} = ${i};`,
            );
            const out: string[] = [];
            const added: number[] = [];
            let i = 0;
            let dropped = 0;
            for (const [op] of f.edits) {
              const fresh = `export const n${counter++} = 0;`;
              if (op === "insert") {
                out.push(fresh);
                added.push(out.length);
              } else if (i < lines.length) {
                if (op === "keep") {
                  out.push(lines[i] ?? "");
                } else if (op === "replace") {
                  out.push(fresh);
                  added.push(out.length);
                } else {
                  dropped++;
                }
                i++;
              }
            }
            out.push(...lines.slice(i));
            const eol = f.crlf ? "\r\n" : "\n";
            base[`src/${f.name}.ts`] = lines.map((l) => l + eol).join("");
            // Only clearly similar files are renamed, so git's 50% similarity rule pairs them.
            const similar = lines.length >= 6 && added.length <= 1 && dropped === 0;
            const headPath = f.rename && similar ? `lib/${f.name}.ts` : `src/${f.name}.ts`;
            head[`src/${f.name}.ts`] = out.map((l) => l + eol).join("");
            if (headPath !== `src/${f.name}.ts`) {
              renames[`src/${f.name}.ts`] = headPath;
            }
            if (added.length > 0 || headPath !== `src/${f.name}.ts`) {
              expected.set(headPath, added);
            }
          }
          for (const path of Object.keys(symlinks)) {
            head[path] = { symlink: "elsewhere.ts" };
          }
          const r = createFixtureRepo({ base, head, headRenames: renames });
          try {
            const run = scopeOf(r, branch);
            const actual = new Map(run.scope.files.map((f) => [f.path, [...f.lines]]));
            for (const path of Object.keys(symlinks)) {
              expect(skippedMap(run)[path]).toBe("symlink");
            }
            for (const [path, lines] of expected) {
              expect(actual.get(path) ?? []).toEqual(lines);
            }
            for (const [path, lines] of actual) {
              expect(lines).toEqual(expected.get(path) ?? []);
            }
          } finally {
            r.cleanup();
          }
        },
      ),
      { numRuns: 40 },
    );
    // 40 real repositories: about 20 s alone, over 50 s when the whole suite runs in parallel
    // under coverage. The limit only bounds wall time; every run is still checked.
  }, 180_000);
});
