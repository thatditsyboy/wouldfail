// MUT: caps and line-first sampling (06a TC-MUT-035, 039, 041, 085, 086, 088; FR-12 as amended
// by PLAN §3.6.3) and the default seed (TC-MUT-042).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { deriveSeed, seededHash, sha256Hex } from "../../../src/core/hash.ts";
import { type SampleItem, sampleLineFirst } from "../../../src/mutate/sample.ts";

/** Property-test runs: FAST_CHECK_RUNS overrides the default (the nightly job sets 10,000). */
const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);

interface Item extends SampleItem {
  readonly n: number;
}

/** Items from (file, line, priorities) shapes; fingerprints are unique. */
function itemsOf(
  shape: ReadonlyArray<{ file: number; line: number; priorities: number[] }>,
): Item[] {
  let n = 0;
  return shape.flatMap(({ file, line, priorities }) =>
    priorities.map((priority, k) => ({
      file: `src/f${file}.ts`,
      line,
      priority,
      fingerprint: `src/f${file}.ts#boundary#${(n++).toString(16).padStart(8, "0")}-${line}-${k}`,
      n,
    })),
  );
}

const shapeArb = fc
  .uniqueArray(
    fc.record({
      file: fc.integer({ min: 0, max: 9 }),
      line: fc.integer({ min: 1, max: 40 }),
      priorities: fc.array(fc.integer({ min: 0, max: 8 }), { minLength: 1, maxLength: 4 }),
    }),
    { selector: (s) => `${s.file}:${s.line}`, minLength: 1, maxLength: 80 },
  )
  .map(itemsOf);

const sample = (items: readonly Item[], cap: number, seed = 7, perLine = 2) =>
  sampleLineFirst({ items, seed, cap, perLine, forced: new Set(), isValid: () => true });

const lineKey = (i: SampleItem) => `${i.file}:${i.line}`;

describe("line-first sampling", () => {
  it("TC-MUT-088 line-first invariant (property)", () => {
    fc.assert(
      fc.property(
        shapeArb,
        fc.integer({ min: 1, max: 60 }),
        fc.nat(),
        fc.integer({ min: 1, max: 4 }),
        (items, cap, seed, perLine) => {
          const out = sample(items, cap, seed, perLine);
          const { selected } = out;
          // OQ-03: every file with a candidate is either sampled or listed as not sampled.
          const allFiles = new Set(items.map((i) => i.file));
          const sampledFiles = new Set(selected.map((i) => i.file));
          expect(out.files).toEqual({ sampled: sampledFiles.size, total: allFiles.size });
          expect(new Set(out.notSampled)).toEqual(
            new Set([...allFiles].filter((f) => !sampledFiles.has(f))),
          );
          const lines = new Set(items.map(lineKey));
          const firstPicks = new Map<string, Item>();
          const counts = new Map<string, number>();
          let secondBeforeAll = false;
          for (const item of selected) {
            const k = lineKey(item);
            counts.set(k, (counts.get(k) ?? 0) + 1);
            if ((counts.get(k) ?? 0) === 1) {
              firstPicks.set(k, item);
            } else if (firstPicks.size < lines.size) {
              secondBeforeAll = true;
            }
          }
          expect(secondBeforeAll).toBe(false);
          const perLineTotal = [...lines].reduce(
            (n, k) => n + Math.min(perLine, items.filter((i) => lineKey(i) === k).length),
            0,
          );
          expect(selected.length).toBe(Math.min(cap, perLineTotal));
          for (const [k, first] of firstPicks) {
            const best = Math.min(...items.filter((i) => lineKey(i) === k).map((i) => i.priority));
            expect(first.priority).toBe(best);
          }
          for (const count of counts.values()) {
            expect(count).toBeLessThanOrEqual(perLine);
          }
          const reversed = sample([...items].reverse(), cap, seed, perLine).selected;
          expect(reversed.map((i) => i.fingerprint)).toEqual(selected.map((i) => i.fingerprint));
        },
      ),
      { numRuns: runs(200) },
    );
  });

  it("TC-MUT-039 stratification: every file gets one while files ≤ cap (property)", () => {
    fc.assert(
      fc.property(shapeArb, fc.integer({ min: 1, max: 60 }), fc.nat(), (items, cap, seed) => {
        const files = new Set(items.map((i) => i.file));
        fc.pre(files.size <= cap);
        const chosen = new Set(sample(items, cap, seed).selected.map((i) => i.file));
        expect(chosen).toEqual(files);
      }),
      { numRuns: runs(200) },
    );
  });

  it("TC-MUT-041 same seed, same selection and order (property)", () => {
    fc.assert(
      fc.property(shapeArb, fc.integer({ min: 1, max: 60 }), fc.nat(), (items, cap, seed) => {
        const a = sample(items, cap, seed).selected.map((i) => i.fingerprint);
        const b = sample([...items].reverse(), cap, seed).selected.map((i) => i.fingerprint);
        expect(b).toEqual(a);
      }),
      { numRuns: runs(200) },
    );
  });

  it("TC-MUT-085 more mutant lines than the cap: one per line, seeded, round-robin over seeded files", () => {
    const items = itemsOf(
      Array.from({ length: 60 }, (_, i) => ({ file: i % 3, line: i + 1, priorities: [0, 1] })),
    );
    const a = sample(items, 50, 42).selected;
    expect(a).toHaveLength(50);
    expect(new Set(a.map(lineKey)).size).toBe(50);
    // Round-robin over the files in H(seed, path) order (OQ-03): each turn visits every file
    // once, in the same order.
    const turn = a.slice(0, 3).map((i) => i.file);
    expect(new Set(turn).size).toBe(3);
    expect(a.slice(3, 6).map((i) => i.file)).toEqual(turn);
    const byHash = ["src/f0.ts", "src/f1.ts", "src/f2.ts"].sort((x, y) => {
      const hx = seededHash(42, x);
      const hy = seededHash(42, y);
      return hx < hy ? -1 : hx > hy ? 1 : 0;
    });
    expect(turn).toEqual(byHash);
    expect(sample(items, 50, 42).selected).toEqual(a);
    expect(sample(items, 50, 43).selected.map(lineKey)).not.toEqual(a.map(lineKey));
    fc.assert(
      fc.property(shapeArb, fc.integer({ min: 1, max: 60 }), fc.nat(), (pool, cap, seed) => {
        const lines = new Set(pool.map(lineKey)).size;
        const got = sample(pool, cap, seed, 1).selected;
        expect(new Set(got.map(lineKey)).size).toBe(Math.min(lines, cap));
      }),
      { numRuns: runs(100) },
    );
  });

  it("OQ-03 padding attack: earlier-sorting filler files cannot push a file out of the sample", () => {
    // 60 filler files named to sort before the one real change, cap 50.
    const fillers = Array.from({ length: 60 }, (_, i) => ({
      file: `src/a${String(i).padStart(2, "0")}.ts`,
      line: 1,
      priority: 0,
      fingerprint: `src/a${i}.ts#boundary#${i.toString(16).padStart(8, "0")}`,
    }));
    const hollow = {
      file: "src/zz-hollow.ts",
      line: 7,
      priority: 0,
      fingerprint: "src/zz-hollow.ts#boundary#ffffffff",
    };
    const items = [...fillers, hollow];
    let sampled = 0;
    for (let seed = 0; seed < 200; seed++) {
      const out = sampleLineFirst({
        items,
        seed,
        cap: 50,
        perLine: 2,
        forced: new Set(),
        isValid: () => true,
      });
      const hit = out.selected.some((i) => i.file === hollow.file);
      sampled += hit ? 1 : 0;
      expect(out.files).toEqual({ sampled: 50, total: 61 });
      expect(out.notSampled).toHaveLength(11);
      expect(out.notSampled.includes(hollow.file)).toBe(!hit);
    }
    // Path order would sample it for no seed; a seeded file order gives it about 50/61.
    expect(sampled).toBeGreaterThan(120);
    expect(sampled).toBeLessThan(200);
  });

  it("OQ-03 files with candidates but no mutant are listed as not sampled", () => {
    const items = itemsOf(
      Array.from({ length: 5 }, (_, i) => ({ file: i, line: 1, priorities: [0] })),
    );
    const out = sample(items, 3, 9);
    expect(out.files).toEqual({ sampled: 3, total: 5 });
    expect(out.notSampled).toHaveLength(2);
    expect(new Set([...out.notSampled, ...out.selected.map((i) => i.file)]).size).toBe(5);
    expect(sample(items, 5, 9).notSampled).toEqual([]);
  });

  it("TC-MUT-097 ph3 (M5): every candidate line without a mutant is named per file (property)", () => {
    fc.assert(
      fc.property(shapeArb, fc.integer({ min: 1, max: 60 }), fc.nat(), (items, cap, seed) => {
        const out = sample(items, cap, seed);
        const mutated = new Set(out.selected.map(lineKey));
        const expected = new Map<string, number[]>();
        for (const key of new Set(items.map(lineKey))) {
          if (!mutated.has(key)) {
            const [file = "", line = "0"] = key.split(":");
            expected.set(file, [...(expected.get(file) ?? []), Number(line)]);
          }
        }
        for (const lines of expected.values()) {
          lines.sort((a, b) => a - b);
        }
        expect(new Map(out.unsampledLines)).toEqual(expected);
        const listed = [...out.unsampledLines.values()].reduce((n, l) => n + l.length, 0);
        expect(listed).toBe(out.lines.total - out.lines.mutated);
      }),
      { numRuns: runs(200) },
    );
  });

  it("TC-MUT-086 forced fingerprints go first and count toward the cap", () => {
    const items = itemsOf(
      Array.from({ length: 10 }, (_, i) => ({ file: 0, line: i + 1, priorities: [0, 1] })),
    );
    const forced = items.filter((i) => i.priority === 1).slice(0, 3);
    const out = sampleLineFirst({
      items,
      seed: 1,
      cap: 6,
      perLine: 2,
      forced: new Set([...forced.map((f) => f.fingerprint), "src/gone.ts#boundary#deadbeef"]),
      isValid: () => true,
    });
    expect(
      out.selected
        .slice(0, 3)
        .map((i) => i.fingerprint)
        .sort(),
    ).toEqual(forced.map((f) => f.fingerprint).sort());
    expect(out.selected).toHaveLength(6);
    const forcedLines = new Set(forced.map(lineKey));
    expect(out.selected.slice(3).some((i) => forcedLines.has(lineKey(i)))).toBe(false);
  });

  it("invalid candidates are skipped for the next one on the same line", () => {
    const items = itemsOf([{ file: 0, line: 1, priorities: [0, 1] }]);
    const out = sampleLineFirst({
      items,
      seed: 1,
      cap: 5,
      perLine: 2,
      forced: new Set(),
      isValid: (i) => i.priority !== 0,
    });
    expect(out.selected.map((i) => i.priority)).toEqual([1]);
    expect(out.invalid.map((i) => i.priority)).toEqual([0]);
    expect(out.lines).toEqual({ mutated: 1, total: 1 });
  });
});

/** The TC-MUT-042 vector, computed independently in the test as `expected`. */
const KNOWN = 1278815693;

describe("seed", () => {
  it("TC-MUT-042 default seed derivation (known vector, base and head trees, OQ-03)", () => {
    const base = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const head = "5c3f3b6e2a1d0c9b8a7f6e5d4c3b2a1908f7e6d5";
    const files = [
      { path: "src/a.ts", content: Buffer.from("a") },
      { path: "src/b.ts", content: Buffer.from("b") },
    ];
    const text = `wouldfail-seed-v1\0${base}\0${head}\0src/a.ts\0${sha256Hex("a")}\0src/b.ts\0${sha256Hex("b")}`;
    const expected = Number(BigInt(`0x${sha256Hex(text).slice(0, 16)}`) % 2n ** 32n);
    expect(deriveSeed(base, head, files)).toBe(expected);
    expect(deriveSeed(base, head, files)).toBe(KNOWN);
    const other = [files[0] as (typeof files)[0], { path: "src/b.ts", content: Buffer.from("c") }];
    expect(deriveSeed(base, head, other)).not.toBe(expected);
    expect(deriveSeed(base, base, files)).not.toBe(expected);
  });
});

describe("escalation reserve (PR-3A-12)", () => {
  const items = itemsOf([
    { file: 0, line: 1, priorities: [0, 1, 2, 3] },
    { file: 0, line: 2, priorities: [0] },
    { file: 1, line: 5, priorities: [2, 0, 1] },
  ]);

  it("holds each sampled line's next candidate in its own order, when the cap has room", () => {
    const out = sample(items, 30, 7, 2);
    const reserve = out.reserve.map((i) => `${lineKey(i)} p${i.priority}`).sort();
    // Lines 1 and 5 keep a third candidate; line 2 has none left.
    expect(reserve).toEqual(["src/f0.ts:1 p2", "src/f1.ts:5 p2"]);
    for (const r of out.reserve) {
      expect(out.selected).not.toContain(r);
    }
  });

  it("PE-14 last resorts are offered only without another candidate, never selected", () => {
    const lastResort = itemsOf([
      { file: 0, line: 1, priorities: [9] },
      { file: 0, line: 2, priorities: [9] },
      { file: 2, line: 7, priorities: [9] },
      { file: 2, line: 8, priorities: [9] },
    ]);
    const run = (cap: number) =>
      sampleLineFirst({
        items,
        lastResort,
        seed: 7,
        cap,
        perLine: 2,
        forced: new Set(),
        isValid: () => true,
      });
    const out = run(30);
    const without = sample(items, 30, 7, 2);
    expect(out.selected).toEqual(without.selected);
    expect(out.lines).toEqual(without.lines);
    expect(out.reserve.map((i) => `${lineKey(i)} p${i.priority}`).sort()).toEqual([
      "src/f0.ts:1 p2",
      "src/f0.ts:2 p9",
      "src/f1.ts:5 p2",
      "src/f2.ts:7 p9",
      "src/f2.ts:8 p9",
    ]);
    // Room for one more run: one of the lines that have nothing else, not both.
    const tight = run(without.selected.length + 1);
    expect(tight.reserve.filter((i) => i.file === "src/f2.ts")).toHaveLength(1);
    expect(run(3).reserve).toEqual([]);
  });

  it("is empty when the cap is used up, and skips invalid candidates without reporting them", () => {
    expect(sample(items, 3, 7, 2).reserve).toEqual([]);
    const out = sampleLineFirst({
      items,
      seed: 7,
      cap: 30,
      perLine: 2,
      forced: new Set(),
      isValid: (i) => !(i.file === "src/f0.ts" && i.line === 1 && i.priority === 2),
    });
    expect(out.reserve.find((i) => lineKey(i) === "src/f0.ts:1")?.priority).toBe(3);
    expect(out.invalid).toEqual([]);
  });
});
