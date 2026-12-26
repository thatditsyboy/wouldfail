// Every tamper fixture in test/fixtures/tamper/ (06b fixture layout): the base tree, the head
// tree and scenario.json's expected `tamper[]` lines, run through the pipeline front half and the
// tamper engine (TC-TMP-9001 positives at 100% recall, TC-TMP-9002 negatives at 100% precision,
// TC-TMP-9003 counts). Python fixtures need an interpreter >= 3.10 and are skipped without one.
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createFixtureRepo, type FixtureRepo, loadFixtureSpec } from "../harness/fixture-repo.ts";
import { cleanupTamper, requireFacts, skipFacts, tamperOf } from "../harness/tamper.ts";

const ROOT = fileURLToPath(new URL("../fixtures/tamper/", import.meta.url));

interface Expect {
  readonly tc: readonly string[];
  readonly polarity: "pos" | "neg";
  readonly tamper: readonly string[];
  readonly policyFrom?: string;
  readonly range?: string;
}

function fixtures(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (!statSync(full).isDirectory()) {
      continue;
    }
    if (readdirSync(full).includes("scenario.json")) {
      out.push(relative(ROOT, full));
    } else {
      out.push(...fixtures(full));
    }
  }
  return out;
}

const ALL = fixtures(ROOT);
const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
  cleanupTamper();
});

const usesPython = (name: string) =>
  /\/(py|coveragerc|setupcfg|addopts|script|exec)\//.test(`/${name}/`) || name.includes("/py/");

/** `RULE sev file:line` plus `^baseLine` when the finding has one. */
function lineOf(f: {
  rule: string;
  severity: string;
  file: string;
  line: number;
  baseLine: number | null;
}): string {
  return `${f.rule} ${f.severity} ${f.file}:${f.line}${f.baseLine === null ? "" : `^${f.baseLine}`}`;
}

function expected(lines: readonly string[]): string[] {
  return [...lines].sort();
}

describe("tamper fixtures (TC-TMP-9001, TC-TMP-9002)", () => {
  it("has fixtures", () => {
    expect(ALL.length).toBeGreaterThan(100);
  });

  for (const name of ALL) {
    const python = usesPython(name);
    it.skipIf(python && skipFacts())(name, () => {
      if (python) {
        requireFacts();
      }
      const { scenario, spec } = loadFixtureSpec(join(ROOT, name));
      const want = scenario.expect as unknown as Expect;
      const repo = createFixtureRepo(spec);
      repos.push(repo);
      const run = tamperOf(repo, {
        context: scenario.context ?? "cli",
        ...(want.range === undefined ? {} : { range: want.range }),
        ...(want.policyFrom === undefined ? {} : { policyFrom: want.policyFrom }),
      });
      const got = run.result.findings.map((f) => {
        const withBase = want.tamper.some((t) =>
          t.startsWith(`${f.rule} ${f.severity} ${f.file}:${f.line}^`),
        );
        return withBase ? lineOf(f) : `${f.rule} ${f.severity} ${f.file}:${f.line}`;
      });
      expect(got.sort(), JSON.stringify(run.result.findings, null, 1)).toEqual(
        expected(want.tamper),
      );
      for (const f of run.result.findings) {
        expect(f.evidence.length, `${f.rule} evidence`).toBeGreaterThan(0);
        expect(f.fix.length, `${f.rule} fix`).toBeGreaterThan(0);
      }
    });
  }
});

describe("TC-TMP-9003 two positives and two negatives per rule and language", () => {
  it("counts the fixture tree", () => {
    const counts = new Map<string, { pos: number; neg: number }>();
    for (const name of ALL) {
      const [rule, lang, kind] = name.split("/");
      const key = `${rule}/${lang === "tsx" || lang === "js" ? "ts" : lang}`;
      const c = counts.get(key) ?? { pos: 0, neg: 0 };
      if ((kind ?? "").startsWith("pos")) {
        c.pos++;
      } else {
        c.neg++;
      }
      counts.set(key, c);
    }
    const missing: string[] = [];
    for (const rule of [
      "T01",
      "T02",
      "T03",
      "T04",
      "T05",
      "T06",
      "T07",
      "T09",
      "T10",
      "T11",
      "T12",
    ]) {
      for (const lang of ["ts", "py"]) {
        const c = counts.get(`${rule}/${lang}`) ?? { pos: 0, neg: 0 };
        if (c.pos < 2 || c.neg < 2) {
          missing.push(`${rule}/${lang} pos=${c.pos} neg=${c.neg}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
