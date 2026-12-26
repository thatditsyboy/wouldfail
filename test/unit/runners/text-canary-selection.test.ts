/**
 * Ruling P4-D14: the JS text canary selects its test files the way a mutant does. It used to run
 * the union of every planned selection, an argv no mutant run ever had, so a test could spot it
 * by the files it was given. Its selection must be exactly one planned mutant's. PE-50: only a
 * mutant whose file got the edit carries it; PE-55: a pool with such a mutant always has a text canary.
 */
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { Run } from "../../../src/runners/run-context.ts";

/** Files the text canary can put no edit in (PE-50): `textCanaryBytes` is null for them. */
const noEdit = new Set<string>();

vi.mock("../../../src/runners/js-package.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/js-package.ts")>();
  return {
    ...real,
    textCanaryBytes: (file: { path: string }) =>
      noEdit.has(file.path) ? null : Buffer.from("text"),
    statementCanaryBytes: () => Buffer.from("statement"),
  };
});

const { planCanaries, textCanaryCarriers } = await import("../../../src/runners/run-canaries.ts");
const placement = await import("../../../src/runners/canary-placement.ts");

/** Mutants over two files, each with its own test file and timeout. */
function planned(): Planned[] {
  return Array.from({ length: 6 }, (_, i) => ({
    mutant: { id: `m${i}`, file: i % 2 === 0 ? "src/a.ts" : "src/b.ts", anchor: { line: i + 1 } },
    selection: { tests: [`test/t${i}.test.ts`], coveringTests: [] },
    timeoutMs: 1_000 * (i + 1),
  })) as unknown as Planned[];
}

const run = {
  random: (n: number) => randomBytes(n),
  env: { load: "../.0123456789abcdef" },
  deps: { logger: { event: () => undefined } },
} as unknown as Run;
const plan = {
  files: new Map([
    ["src/a.ts", { path: "src/a.ts", headerAt: 0 }],
    ["src/b.ts", { path: "src/b.ts", headerAt: 0 }],
  ]),
  siteOf: new Map(),
  sites: new Map(),
};

/** A seeded byte stream, so a draw is reproducible per seed. */
function seeded(seed: string): Run {
  let counter = 0;
  return {
    ...run,
    random: (n: number) => {
      const out = Buffer.alloc(n);
      for (let i = 0; i < n; i += 32) {
        createHash("sha256").update(`${seed}:${counter++}`).digest().copy(out, i);
      }
      return out;
    },
  } as unknown as Run;
}

describe("P4-D14, PE-43, PE-54: a text canary's selection is one of its pool's partners", () => {
  it("each text canary runs one partner's selection, never the union; the others get statement canaries", () => {
    const list = planned();
    // m0, m2, m4 are in src/a.ts, m1, m3, m5 in src/b.ts: one text canary per file drawn from.
    for (const [order, files] of [
      [[2, 0, 4], 1],
      [[5, 5, 1], 1],
      [[0, 3, 3], 2],
    ] as const) {
      const partners = order.map((i) => list[i] as Planned);
      const canaries = planCanaries(run, {} as never, plan as never, list, partners);
      // One canary per partner, in partner order.
      expect(canaries).toHaveLength(3);
      const texts = canaries.filter((c) => c.kind === "text");
      expect(texts).toHaveLength(files);
      expect(new Set(texts.map((t) => t.planned.mutant.file)).size).toBe(files);
      canaries.forEach((c, i) => {
        if (c.kind === "text") {
          expect(c.planned.mutant.id).toBe(partners[i]?.mutant.id);
          expect(c.planned.selection.tests).toEqual(partners[i]?.selection.tests);
          // It still edits every planned file, and its wall-clock cap covers the slowest mutant.
          expect(c.writes).toHaveLength(2);
          expect(c.planned.timeoutMs).toBe(6_000);
        } else {
          expect(c.kind).toBe("statement");
          expect(c.planned).toBe(partners[i]);
        }
      });
    }
  });
});

describe("PE-50: the text canary only takes the selection of a mutant in a file it edited", () => {
  it("never draws a partner from a file with no text edit, over 500 seeds", () => {
    noEdit.add("src/b.ts");
    try {
      const list = planned();
      // m1 and m3 are in src/b.ts, which gets no edit. Before PE-50 the first partner, m1, was
      // the text canary in every one of these runs: its tests load no edited file.
      const partners = [1, 0, 3, 2].map((i) => list[i] as Planned);
      const drawn = new Set<string>();
      for (let seed = 0; seed < 500; seed++) {
        const canaries = planCanaries(
          seeded(`pe50-${seed}`),
          {} as never,
          plan as never,
          list,
          partners,
        );
        const text = canaries.find((c) => c.kind === "text");
        expect(text?.writes.map((w) => w.file.path)).toEqual(["src/a.ts"]);
        expect(text?.planned.mutant.file, `seed ${seed}`).toBe("src/a.ts");
        drawn.add(text?.planned.mutant.id ?? "");
        // The full count still runs, and the owed partners are the same: one canary each.
        expect(canaries.map((c) => c.planned.mutant.id)).toEqual(["m1", "m0", "m3", "m2"]);
      }
      // Still drawn at random among the carriers (m0 and m2).
      expect([...drawn].sort()).toEqual(["m0", "m2"]);
    } finally {
      noEdit.clear();
    }
  });

  it("no carrier: no text canary, and statement canaries keep the full count", () => {
    noEdit.add("src/a.ts");
    noEdit.add("src/b.ts");
    try {
      const list = planned();
      const canaries = planCanaries(run, {} as never, plan as never, list, list.slice(0, 3));
      expect(canaries.map((c) => c.kind)).toEqual(["statement", "statement", "statement"]);
    } finally {
      noEdit.clear();
    }
  });

  it("a mutant with no selection of its own is never a carrier", () => {
    const list = planned().map((p, i) =>
      i === 0 ? ({ ...p, selection: { tests: [], coveringTests: [] } } as Planned) : p,
    );
    const carriers = textCanaryCarriers(list, new Set(["src/a.ts"]));
    expect(carriers.map((p) => p.mutant.id)).toEqual(["m2", "m4"]);
  });
});

describe("PE-55: a pool with a mutant that can carry the text canary always has one", () => {
  const { assignPartners, poolCanaryCount } = placement;

  /** 30 mutants; only those in `carrying` are in src/a.ts (edited), the rest in src/b.ts. */
  function pool30(carrying: ReadonlySet<number>): Planned[] {
    return Array.from({ length: 30 }, (_, i) => ({
      mutant: { id: `m${i}`, file: carrying.has(i) ? "src/a.ts" : "src/b.ts", anchor: { line: i } },
      selection: { tests: [`test/t${i}.test.ts`], coveringTests: [] },
      timeoutMs: 1_000,
    })) as unknown as Planned[];
  }

  function draw(seed: string, list: readonly Planned[]) {
    const r = seeded(seed);
    const carriers = textCanaryCarriers(list, new Set(["src/a.ts"]));
    const partners = assignPartners(r, list, poolCanaryCount(list.length), carriers);
    return { partners, canaries: planCanaries(r, {} as never, plan as never, list, partners) };
  }

  it("30 mutants, one carrier: a text canary in every one of 500 seeds, at the same count", () => {
    noEdit.add("src/b.ts");
    try {
      const list = pool30(new Set([17]));
      const at = new Set<number>();
      for (let seed = 0; seed < 500; seed++) {
        const { partners, canaries } = draw(`pe55-${seed}`, list);
        const text = canaries.filter((c) => c.kind === "text");
        expect(text, `seed ${seed}`).toHaveLength(1);
        expect(text[0]?.planned.mutant.id).toBe("m17");
        // The count and the owed partners are the draw's: distinct, one canary each.
        expect(canaries).toHaveLength(poolCanaryCount(30));
        expect(new Set(partners.map((p) => p.mutant.id)).size).toBe(partners.length);
        expect(canaries.map((c) => c.planned.mutant.id)).toEqual(partners.map((p) => p.mutant.id));
        at.add(canaries.indexOf(text[0] as never));
      }
      // The carrier's slot is not fixed, so no position marks the text canary.
      expect(at.size).toBe(poolCanaryCount(30));
    } finally {
      noEdit.clear();
    }
  });

  it("five carriers: the CSPRNG still decides among all of them", () => {
    noEdit.add("src/b.ts");
    try {
      const list = pool30(new Set([3, 9, 14, 22, 28]));
      const seen = new Map<string, number>();
      for (let seed = 0; seed < 500; seed++) {
        const text = draw(`pe55-five-${seed}`, list).canaries.filter((c) => c.kind === "text");
        expect(text, `seed ${seed}`).toHaveLength(1);
        const id = text[0]?.planned.mutant.id ?? "";
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
      expect([...seen.keys()].sort()).toEqual(["m14", "m22", "m28", "m3", "m9"]);
      // Uniform: 100 each expected; a fair draw stays well inside 50..150 over 500 seeds.
      for (const n of seen.values()) {
        expect(n).toBeGreaterThan(50);
        expect(n).toBeLessThan(150);
      }
    } finally {
      noEdit.clear();
    }
  });

  it("no carrier: the draw is as before, and statement canaries keep the full count", () => {
    noEdit.add("src/a.ts");
    noEdit.add("src/b.ts");
    try {
      const { canaries } = draw("pe55-none", pool30(new Set()));
      expect(canaries.map((c) => c.kind)).toEqual(
        Array.from({ length: poolCanaryCount(30) }, () => "statement"),
      );
    } finally {
      noEdit.clear();
    }
  });
});

describe("PE-54: every edited file a partner was drawn from gets a text canary", () => {
  const { assignPartners, poolCanaryCount } = placement;

  /** `n` mutants spread over `files` edited files (round robin), each with its own test file. */
  function pool(n: number, files: number): Planned[] {
    return Array.from({ length: n }, (_, i) => ({
      mutant: { id: `m${i}`, file: `src/f${i % files}.ts`, anchor: { line: i } },
      selection: { tests: [`test/t${i}.test.ts`], coveringTests: [] },
      timeoutMs: 1_000,
    })) as unknown as Planned[];
  }
  const planOf = (files: number) => ({
    files: new Map(
      Array.from({ length: files }, (_, i) => [
        `src/f${i}.ts`,
        { path: `src/f${i}.ts`, headerAt: 0 },
      ]),
    ),
    siteOf: new Map(),
    sites: new Map(),
  });

  for (const [n, files] of [
    [7, 2],
    [10, 3],
    [20, 4],
    [30, 12],
    [2, 2],
  ] as const) {
    it(`${n} mutants over ${files} files: 500 seeds`, () => {
      const list = pool(n, files);
      const p = planOf(files);
      const edited = new Set(list.map((m) => m.mutant.file));
      const carriers = textCanaryCarriers(list, edited);
      for (let seed = 0; seed < 500; seed++) {
        const r = seeded(`pe54-${n}-${files}-${seed}`);
        const partners = assignPartners(r, list, poolCanaryCount(n), carriers);
        const canaries = planCanaries(r, {} as never, p as never, list, partners);
        const said = `seed ${seed}`;
        // Count and lists are the draw's: one canary per partner, each with its partner's list.
        expect(canaries, said).toHaveLength(poolCanaryCount(n));
        expect(
          canaries.map((c) => c.planned.mutant.id),
          said,
        ).toEqual(partners.map((q) => q.mutant.id));
        canaries.forEach((c, i) => {
          expect(c.planned.selection.tests, said).toEqual(partners[i]?.selection.tests);
        });
        // One text canary per file drawn from, unless that would leave no statement canary.
        const drawnFiles = new Set(partners.map((q) => q.mutant.file));
        const textFiles = canaries
          .filter((c) => c.kind === "text")
          .map((c) => c.planned.mutant.file);
        expect(new Set(textFiles).size, said).toBe(textFiles.length);
        const statements = canaries.filter((c) => c.kind === "statement").length;
        expect(statements, said).toBeGreaterThan(0);
        const owed = drawnFiles.size === canaries.length ? drawnFiles.size - 1 : drawnFiles.size;
        expect(textFiles.length, said).toBe(owed);
      }
    });
  }

  it("an edited file with no drawn partner gets none, and a file with no edit never does", () => {
    noEdit.add("src/b.ts");
    try {
      const list = planned();
      for (let seed = 0; seed < 200; seed++) {
        const canaries = planCanaries(seeded(`pe54-b-${seed}`), {} as never, plan as never, list, [
          list[1] as Planned,
          list[3] as Planned,
          list[0] as Planned,
        ]);
        expect(canaries.map((c) => c.kind)).toEqual(["statement", "statement", "text"]);
      }
    } finally {
      noEdit.clear();
    }
  });
});

describe("PE-73: in a --cmd job a mutant in an edited file carries the text canary", () => {
  const { assignPartners, poolCanaryCount } = placement;
  /** 10 mutants as a --cmd job plans them: no selection of their own. */
  const cmdPool = (): Planned[] =>
    Array.from({ length: 10 }, (_, i) => ({
      mutant: { id: `m${i}`, file: i < 3 ? "src/a.ts" : "src/b.ts", anchor: { line: i } },
      selection: { tests: [], coveringTests: [] },
      timeoutMs: 1_000,
    })) as unknown as Planned[];

  it("a --cmd job with one editable file gets a text canary in every one of 500 seeds", () => {
    noEdit.add("src/b.ts");
    try {
      const list = cmdPool();
      const job = { cmd: "node --test" } as never;
      const carriers = textCanaryCarriers(list, new Set(["src/a.ts"]), true);
      expect(carriers.map((p) => p.mutant.id)).toEqual(["m0", "m1", "m2"]);
      for (let seed = 0; seed < 500; seed++) {
        const r = seeded(`pe73-${seed}`);
        const partners = assignPartners(r, list, poolCanaryCount(10), carriers);
        const canaries = planCanaries(r, job, plan as never, list, partners);
        const text = canaries.filter((c) => c.kind === "text");
        expect(text, `seed ${seed}`).toHaveLength(1);
        expect(text[0]?.planned.mutant.file, `seed ${seed}`).toBe("src/a.ts");
        expect(canaries).toHaveLength(poolCanaryCount(10));
      }
    } finally {
      noEdit.clear();
    }
  });

  it("the same mutants in a job with a selection (empty lists: uncovered) carry none (PE-50)", () => {
    noEdit.add("src/b.ts");
    try {
      const list = cmdPool();
      expect(textCanaryCarriers(list, new Set(["src/a.ts"]))).toEqual([]);
      const job = { cmd: null } as never;
      for (let seed = 0; seed < 100; seed++) {
        const r = seeded(`pe73-sel-${seed}`);
        const partners = assignPartners(r, list, poolCanaryCount(10), []);
        const canaries = planCanaries(r, job, plan as never, list, partners);
        expect(
          canaries.filter((c) => c.kind === "text"),
          `seed ${seed}`,
        ).toEqual([]);
      }
    } finally {
      noEdit.clear();
    }
  });
});
