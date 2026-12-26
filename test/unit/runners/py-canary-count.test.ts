/**
 * PE-45: the Python canary count is delivered, not only requested. With fewer usable sites than
 * canaries, placed canaries run again, each copy with the same edit and partner (PE-43); short of
 * the count only with no site at all, which a job's pool refuses (WF-E307).
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Advisory } from "../../../src/core/errors.ts";
import { deliverCount, type PyCanary } from "../../../src/runners/pytest-attempt.ts";
import type { Run } from "../../../src/runners/run-context.ts";

function fakeRun() {
  const advisories: Advisory[] = [];
  const events: Array<Record<string, unknown>> = [];
  const run = {
    random: (n: number) => randomBytes(n),
    deps: {
      logger: {
        event: (_: string, f: Record<string, unknown>) => events.push(f),
        advisory: (a: Advisory) => advisories.push(a),
      },
    },
  } as unknown as Run;
  return { run, advisories, events };
}
const canary = (site: string) =>
  ({ kind: "statement", planned: { site }, bytes: Buffer.from(site) }) as unknown as PyCanary;

describe("PE-45 Python canary count", () => {
  it("one usable site and six wanted: six canaries, every one that site's edit and partner", () => {
    const { run, advisories, events } = fakeRun();
    const only = canary("a");
    const out = deliverCount(run, [only], 6);
    expect(out).toHaveLength(6);
    expect(new Set(out).size).toBe(6);
    for (const c of out) {
      expect(c.planned).toBe(only.planned);
      expect(c.bytes).toBe(only.bytes);
    }
    expect(advisories).toEqual([]);
    expect(events).toContainEqual({ phase: "canary-count", wanted: 6, sites: 1, placed: 6 });
  });

  it("enough sites: nothing reused", () => {
    const { run } = fakeRun();
    const sites = ["a", "b", "c"].map(canary);
    expect(deliverCount(run, [...sites], 3)).toEqual(sites);
  });

  it("no usable site: nothing to reuse, a job's pool refuses itself (PE-45)", () => {
    const { run, advisories } = fakeRun();
    expect(deliverCount(run, [], 4)).toEqual([]);
    expect(advisories).toEqual([]);
  });
});
