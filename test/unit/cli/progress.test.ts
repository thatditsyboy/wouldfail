// DX-7 (PLAN §3.6.31): "N breaks on M lines, about X s" before the mutants run, and a live counter
// on a terminal; plain lines or nothing otherwise.
import { describe, expect, it } from "vitest";
import { aboutTime, createProgress, estimateLine } from "../../../src/cli/progress.ts";
import { withProgress } from "../../../src/cli/run.ts";

function harness(mode: "auto" | "plain" | "off", tty: boolean) {
  const out: string[] = [];
  let clock = 0;
  const progress = createProgress({
    mode,
    tty,
    write: (text) => out.push(text),
    now: () => {
      clock += 200;
      return clock;
    },
  });
  return { out, progress };
}

describe("DX-7 estimate", () => {
  it("rounds to whole seconds, then minutes", () => {
    expect(aboutTime(0)).toBe("about 1 s");
    expect(aboutTime(7_400)).toBe("about 7 s");
    expect(aboutTime(89_000)).toBe("about 89 s");
    expect(aboutTime(185_000)).toBe("about 3 min");
  });

  it("is the baseline time per round of workers", () => {
    expect(estimateLine({ mutants: 12, lines: 5, workers: 4, baselineMs: 2_000 })).toBe(
      "wouldfail: 12 breaks on 5 lines, about 6 s",
    );
    expect(estimateLine({ mutants: 1, lines: 1, workers: 8, baselineMs: 900 })).toBe(
      "wouldfail: 1 break on 1 line, about 1 s",
    );
  });
});

describe("DX-7 display", () => {
  it("auto on a terminal: one estimate line, then one rewritten counter line, cleared at the end", () => {
    const { out, progress } = harness("auto", true);
    progress?.start({ mutants: 3, lines: 2, workers: 2 });
    progress?.baseline({ wallMs: 1_500, mutants: 3 });
    progress?.baseline({ wallMs: 9_000, mutants: 1 });
    for (const done of [1, 2, 3]) {
      progress?.settled(done);
    }
    progress?.finish();
    expect(out[0]).toBe("wouldfail: 3 breaks on 2 lines, about 3 s\n");
    expect(out.filter((t) => t.endsWith("\n"))).toHaveLength(1);
    expect(out.at(-2)).toBe("\rwouldfail: 3/3 breaks checked");
    expect(out.at(-1)).toMatch(/^\r +\r$/);
  });

  it("auto off a terminal: the estimate line only", () => {
    const { out, progress } = harness("auto", false);
    progress?.start({ mutants: 4, lines: 4, workers: 1 });
    progress?.baseline({ wallMs: 1_000, mutants: 4 });
    for (const done of [1, 2, 3, 4]) {
      progress?.settled(done);
    }
    progress?.finish();
    expect(out).toEqual(["wouldfail: 4 breaks on 4 lines, about 4 s\n"]);
  });

  it("plain: a line at each quarter, never a carriage return", () => {
    const { out, progress } = harness("plain", true);
    progress?.start({ mutants: 8, lines: 3, workers: 2 });
    progress?.baseline({ wallMs: 500, mutants: 8 });
    for (let done = 1; done <= 9; done++) {
      progress?.settled(done);
    }
    progress?.finish();
    expect(out).toEqual([
      "wouldfail: 8 breaks on 3 lines, about 2 s\n",
      "wouldfail: 2/8 breaks checked\n",
      "wouldfail: 4/8 breaks checked\n",
      "wouldfail: 6/8 breaks checked\n",
      "wouldfail: 8/8 breaks checked\n",
    ]);
    expect(out.join("")).not.toContain("\r");
  });

  it("off, or nothing to run: nothing at all", () => {
    expect(harness("off", true).progress).toBeNull();
    const { out, progress } = harness("auto", true);
    progress?.start({ mutants: 0, lines: 0, workers: 1 });
    progress?.baseline({ wallMs: 1_000, mutants: 0 });
    progress?.settled(1);
    progress?.finish();
    expect(out).toEqual([]);
  });
});

describe("review dx-m4: the counter line never outlives the run", () => {
  const live = () => {
    const out: string[] = [];
    let clock = 0;
    const progress = createProgress({
      mode: "auto",
      tty: true,
      write: (t) => out.push(t),
      now: () => (clock += 200),
    });
    progress?.start({ mutants: 4, lines: 2, workers: 1 });
    progress?.baseline({ wallMs: 100, mutants: 4 });
    progress?.settled(1);
    return { out, progress };
  };

  it("a failed run clears it before the error propagates", async () => {
    const { out, progress } = live();
    await expect(
      withProgress(progress, {}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(out.at(-1)).toMatch(/^\r +\r$/);
  });

  it("a signal clears it through the interrupt stack", async () => {
    const { out, progress } = live();
    const stops: Array<() => void> = [];
    let release = () => {};
    const pending = withProgress(
      progress,
      { onInterrupt: (s) => stops.push(s) },
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    expect(stops).toHaveLength(1);
    for (const stop of stops) {
      stop();
    }
    expect(out.at(-1)).toMatch(/^\r +\r$/);
    release();
    await pending;
  });
});
