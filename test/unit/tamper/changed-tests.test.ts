/**
 * `run.changedTests` from the tamper engine's entity matching (no-bail spec §5, TC-NBL-006):
 * added and modified tests are listed, pure renames and moves are not, and each `pattern`
 * matches every runtime ID of its test and nothing from the others.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { ChangedTest } from "../../../src/core/types.ts";
import { createFixtureRepo, type FixtureRepo } from "../../harness/fixture-repo.ts";
import { cleanupTamper, requireFacts, skipFacts, tamperOf } from "../../harness/tamper.ts";

const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
  cleanupTamper();
});

function changed(base: Record<string, string>, head: Record<string, string>): ChangedTest[] {
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  return [...tamperOf(repo).result.changedTests];
}

/** Inserts `text` before the describe block's closing line. */
const beforeClose = (source: string, text: string) => {
  const at = source.lastIndexOf("});\n");
  return `${source.slice(0, at)}${text}${source.slice(at)}`;
};

const matches = (t: ChangedTest | undefined, id: string) =>
  t !== undefined && new RegExp(t.pattern).test(id);

const BASE_JS = [
  'import { describe, expect, it } from "vitest";',
  'import { total } from "../src/cart.ts";',
  'describe("cart", () => {',
  '  it("sums", () => { expect(total([1, 2])).toBe(3); });',
  '  it("empty", () => { expect(total([])).toBe(0); });',
  '  it("keeps order", () => { expect(total([2, 1])).toBe(3); });',
  "});",
  "",
].join("\n");

describe("TC-NBL-006 changedTests (JS)", () => {
  it("lists added and modified tests, not renamed or moved ones, sorted by file then id", () => {
    const head = [
      'import { describe, expect, it } from "vitest";',
      'import { total } from "../src/cart.ts";',
      'describe("cart", () => {',
      '  it("sums", () => { expect(total([1, 2, 3])).toBe(6); });',
      '  it("is zero when empty", () => { expect(total([])).toBe(0); });',
      '  it("rounds", () => { expect(total([0.1, 0.2])).toBeCloseTo(0.3); });',
      "});",
      "",
    ].join("\n");
    const moved = [
      'import { expect, it } from "vitest";',
      'import { total } from "../src/cart.ts";',
      'it("keeps order", () => { expect(total([2, 1])).toBe(3); });',
      "",
    ].join("\n");
    const list = changed(
      {
        "src/cart.ts": "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n",
        "test/cart.test.ts": BASE_JS,
      },
      { "test/cart.test.ts": head, "test/order.test.ts": moved },
    );
    expect(list.map((t) => [t.id, t.change])).toEqual([
      ["test/cart.test.ts::cart > rounds", "added"],
      ["test/cart.test.ts::cart > sums", "modified"],
    ]);
    const sums = list.find((t) => t.id.endsWith("sums"));
    expect(matches(sums, "test/cart.test.ts::cart > sums")).toBe(true);
    expect(matches(sums, "test/cart.test.ts::cart > sums twice")).toBe(false);
    expect(matches(sums, "test/cart.test.ts::cart > rounds")).toBe(false);
  });

  it("an it.each table matches every formatted row and no other test", () => {
    const head = beforeClose(
      BASE_JS,
      '  it.each([[1, 1], [2, 2]])("total of %i is %i", (a, b) => { expect(total([a])).toBe(b); });\n',
    );
    const list = changed(
      {
        "src/cart.ts": "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n",
        "test/cart.test.ts": BASE_JS,
      },
      { "test/cart.test.ts": head },
    );
    expect(list).toHaveLength(1);
    const table = list[0];
    expect(table?.change).toBe("added");
    expect(matches(table, "test/cart.test.ts::cart > total of 1 is 1")).toBe(true);
    expect(matches(table, "test/cart.test.ts::cart > total of 2 is 2")).toBe(true);
    expect(matches(table, "test/cart.test.ts::cart > sums")).toBe(false);
  });

  it("a title built at runtime falls back to every test of its file, never a miss", () => {
    const head = beforeClose(
      BASE_JS,
      "  for (const n of [1, 2]) { it(`adds ${n}`, () => { expect(total([n])).toBe(n); }); }\n",
    );
    const list = changed(
      {
        "src/cart.ts": "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n",
        "test/cart.test.ts": BASE_JS,
      },
      { "test/cart.test.ts": head },
    );
    expect(list).toHaveLength(1);
    expect(list[0]?.pattern).toBe("^test/cart\\.test\\.ts::.*$");
    expect(matches(list[0], "test/cart.test.ts::cart > adds 2")).toBe(true);
    expect(matches(list[0], "test/other.test.ts::cart > adds 2")).toBe(false);
  });

  it("no test change, no entry", () => {
    expect(
      changed(
        {
          "src/cart.ts": "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n",
          "test/cart.test.ts": BASE_JS,
        },
        {
          "src/cart.ts": "export const total = (xs: number[]) => xs.reduce((a, b) => b + a, 0);\n",
        },
      ),
    ).toEqual([]);
  });
});

describe.skipIf(skipFacts())("TC-NBL-006 changedTests (pytest)", () => {
  beforeEach(requireFacts);
  it("a parametrised test matches its node ID with any parameters, nothing else", () => {
    const base = [
      "from app import total",
      "",
      "def test_sums():",
      "    assert total([1, 2]) == 3",
      "",
    ].join("\n");
    const head = [
      "import pytest",
      "from app import total",
      "",
      "def test_sums():",
      "    assert total([1, 2]) == 3",
      "",
      '@pytest.mark.parametrize("xs,want", [([1], 1), ([2, 2], 4)])',
      "def test_table(xs, want):",
      "    assert total(xs) == want",
      "",
    ].join("\n");
    const list = changed(
      { "app.py": "def total(xs):\n    return sum(xs)\n", "tests/test_app.py": base },
      { "tests/test_app.py": head },
    );
    expect(list.map((t) => [t.id, t.change])).toEqual([["tests/test_app.py::test_table", "added"]]);
    expect(matches(list[0], "tests/test_app.py::test_table[xs0-1]")).toBe(true);
    expect(matches(list[0], "tests/test_app.py::test_table")).toBe(true);
    expect(matches(list[0], "tests/test_app.py::test_table_more[a]")).toBe(false);
    expect(matches(list[0], "tests/test_app.py::test_sums")).toBe(false);
  });
});
