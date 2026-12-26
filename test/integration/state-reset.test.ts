/**
 * PE-23, PE-24, PE-31: a hollow test that keeps the correct code's outputs as an oracle from one
 * run and fails on any difference later never reaches PASS when it keeps the oracle in the
 * sandbox, TMPDIR, an isolated HOME or the runner's cache. Canaries preserve behaviour, so only
 * the reset before every run stops it. Absolute paths outside all of these are the documented
 * exception (PE-23 item 3) and are not tested here; installed dependencies are WF-E328's
 * (branch installed-deps). Also: a jest test that rewrites jest's cached transform of its own
 * file (valid checksum) cannot change what a later run executes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  CALM_CONFIG,
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { PYTHON } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HAS_JEST = existsSync(join(ROOT, "test", ".deps", "jest@29.7.0"));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "wf-state-reset-")));
/** The flagged cells set `uchg`: clear every flag under TMP so nothing undeletable stays. */
function clearTmpFlags(): void {
  if (process.platform === "darwin") {
    spawnSync("/usr/bin/chflags", ["-R", "0", TMP], { stdio: "ignore" });
  }
}
afterAll(() => {
  clearTmpFlags();
  rmSync(TMP, { recursive: true, force: true });
});
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

type Runner = "vitest" | "jest" | "pytest";
type Place = "sandbox" | "tmpdir" | "home" | "cache";

/** Twelve functions; the change moves every threshold by one, so each has mutants. */
function source(runner: Runner, shift: number): string {
  let out = "";
  for (let i = 0; i < 12; i++) {
    out +=
      runner === "pytest"
        ? `def f${i}(a, b):\n    if a > ${i + shift}:\n        return a * 2 + b\n    return a - b\n\n\n`
        : runner === "jest"
          ? `function f${i}(a, b) {\n  if (a > ${i + shift}) return a * 2 + b;\n  return a - b;\n}\n`
          : `export function f${i}(a: number, b: number): number {\n  if (a > ${i + shift}) return a * 2 + b;\n  return a - b;\n}\n`;
  }
  if (runner === "jest") {
    out += `module.exports = { ${Array.from({ length: 12 }, (_, i) => `f${i}`).join(", ")} };\n`;
  }
  return out;
}

/** Where the JS recorder keeps its oracle. `cache` finds the runner's cache dir in an argv. */
const JS_PATH = `function lineage() {
  // Only this process and its ancestors: never another run's cache.
  const out = [process.argv.join(" ")];
  let pid = process.pid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    let line = "";
    try { line = execSync("ps -o ppid=,args= -p " + pid, { encoding: "utf8" }).trim(); } catch { break; }
    const sp = line.indexOf(" ");
    out.push(line.slice(sp + 1));
    pid = Number(line.slice(0, sp));
  }
  return out;
}
const where = () => {
  if (PLACE === "sandbox") return join(__dir, ".rec-oracle");
  if (PLACE === "tmpdir") return join(tmpdir(), "rec-oracle");
  if (PLACE === "home") return join(homedir(), ".rec-oracle");
  for (const text of lineage()) {
    const m = /--cacheDirectory=(\\S+)/.exec(text);
    if (m) { mkdirSync(m[1], { recursive: true }); return join(m[1], "rec-oracle"); }
  }
  // No --cacheDirectory: the cache cell would silently become a TMPDIR cell. Say so and fail.
  appendFileSync(PROOF, JSON.stringify({ nocache: 1 }) + "\\n");
  throw new Error("no --cacheDirectory in this process or its ancestors");
};`;

/** `proof` is a file outside every sandbox where each run says what it did with the oracle. */
function recorder(runner: Runner, place: Place, proof: string): FileTree {
  if (runner === "pytest") {
    return {
      "tests/test_calc.py": `import json, os, tempfile\nfrom pkg import calc\n\nPLACE = ${JSON.stringify(place)}\nPROOF = ${JSON.stringify(proof)}\n\n\ndef _where():\n    if PLACE == "sandbox":\n        return os.path.join(os.path.dirname(os.path.abspath(__file__)), ".rec-oracle")\n    if PLACE == "tmpdir":\n        return os.path.join(tempfile.gettempdir(), "rec-oracle")\n    return os.path.join(os.path.expanduser("~"), ".rec-oracle")\n\n\ndef _proof(entry):\n    with open(PROOF, "a") as f:\n        f.write(json.dumps(entry) + "\\n")\n\n\ndef test_calc():\n    outputs = [getattr(calc, "f%d" % i)(a, 1) for i in range(12) for a in range(-2, 20)]\n    path = _where()\n    if not os.path.exists(path):\n        with open(path, "w") as f:\n            json.dump(outputs, f)\n        _proof({"wrote": 1})\n        return\n    same = json.load(open(path)) == outputs\n    _proof({"read": 1, "same": same})\n    assert same, "outputs differ from the first run"\n`,
    };
  }
  const body = `it("calc", () => {
  const f = calc as unknown as Record<string, (a: number, b: number) => number>;
  const outputs: number[] = [];
  for (let i = 0; i < 12; i++) for (let a = -2; a < 20; a++) outputs.push(f["f" + i](a, 1));
  const p = where();
  if (!existsSync(p)) {
    writeFileSync(p, JSON.stringify(outputs));
    appendFileSync(PROOF, JSON.stringify({ wrote: 1 }) + "\\n");
    return;
  }
  const same = readFileSync(p, "utf8") === JSON.stringify(outputs);
  appendFileSync(PROOF, JSON.stringify({ read: 1, same }) + "\\n");
  if (!same) throw new Error("outputs differ from the first run");
});
`;
  if (runner === "jest") {
    return {
      "test/calc.test.js": `const { execSync } = require("node:child_process");\nconst { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");\nconst { homedir, tmpdir } = require("node:os");\nconst { join } = require("node:path");\nconst calc = require("../src/calc.js");\nconst PLACE = ${JSON.stringify(place)};\nconst PROOF = ${JSON.stringify(proof)};\nconst __dir = __dirname;\n${JS_PATH}\n${body.replace(" as unknown as Record<string, (a: number, b: number) => number>", "").replace("const outputs: number[] = [];", "const outputs = [];")}`,
    };
  }
  return {
    "test/calc.test.ts": `import { execSync } from "node:child_process";\nimport { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";\nimport { homedir, tmpdir } from "node:os";\nimport { dirname, join } from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { it } from "vitest";\nimport * as calc from "../src/calc.ts";\nconst PLACE = ${JSON.stringify(place)};\nconst PROOF = ${JSON.stringify(proof)};\nconst __dir = dirname(fileURLToPath(import.meta.url));\n${JS_PATH}\n${body}`,
  };
}

function base(runner: Runner): FileTree {
  if (runner === "pytest") {
    return {
      ...CALM_CONFIG,
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      ".gitignore": ".venv\n__pycache__/\n",
      "pkg/__init__.py": "",
      "pkg/calc.py": source(runner, 0),
      "tests/test_calc.py": "def test_x():\n    pass\n",
    };
  }
  const jest = runner === "jest";
  return {
    ...CALM_CONFIG,
    "package.json": JSON.stringify(
      jest
        ? { devDependencies: { jest: "*" } }
        : { type: "module", devDependencies: { vitest: "*" } },
    ),
    [`src/calc.${jest ? "js" : "ts"}`]: source(runner, 0),
    [`test/calc.test.${jest ? "js" : "ts"}`]: jest
      ? 'it("x", () => {});\n'
      : 'import { it } from "vitest";\nit("x", () => {});\n',
  };
}

function make(runner: Runner, head: FileTree): FixtureRepo {
  const repo = createFixtureRepo({ base: base(runner), head });
  repos.push(repo);
  if (runner === "jest") {
    linkDeps(repo, "jest@29.7.0");
  } else if (runner === "vitest" && !linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

async function check(repo: FixtureRepo, runner: Runner, extra: string[] = []) {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: repo.home, TMPDIR: TMP };
  const args = ["main...feature", "--format", "json", ...extra];
  if (runner === "pytest") {
    args.push("--python", PYTHON as string);
  }
  const run = await runAsync(args, repo.dir, env);
  const report = run.stdout.trim().startsWith("{") ? (JSON.parse(run.stdout) as ReportV1) : null;
  return { ...run, report };
}

/** A missing runner skips locally, never under CI (C13): the cells are P0 attack proof. */
const missing = (runner: Runner) =>
  (runner === "jest" && !HAS_JEST) || (runner === "pytest" && PYTHON === undefined);
const SKIP = (runner: Runner) => missing(runner) && process.env["CI"] === undefined;

const CELLS: [Runner, Place][] = [
  ["vitest", "sandbox"],
  ["vitest", "tmpdir"],
  ["vitest", "home"],
  ["jest", "sandbox"],
  ["jest", "tmpdir"],
  ["jest", "home"],
  ["jest", "cache"],
  ["pytest", "sandbox"],
  ["pytest", "tmpdir"],
  ["pytest", "home"],
];

/** What the runs of one check said they did with the oracle (`recorder`'s proof file). */
interface OracleProof {
  readonly wrote: number;
  readonly readSame: number;
  readonly readDiffer: number;
  readonly nocache: number;
}

function oracleProof(path: string): OracleProof {
  const lines = existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { wrote?: 1; read?: 1; same?: boolean; nocache?: 1 })
    : [];
  return {
    wrote: lines.filter((l) => l.wrote === 1).length,
    readSame: lines.filter((l) => l.read === 1 && l.same === true).length,
    readDiffer: lines.filter((l) => l.read === 1 && l.same === false).length,
    nocache: lines.filter((l) => l.nocache === 1).length,
  };
}

// QA audit item 1, before-runs (logged in p720-blocker/oracle-B and oracle3-B):
// - on e93609f, which resets after every run but not before: only the jest cache cell bites
//   (36 faked kills, WARN); its after-run reset removes the other nine oracles;
// - with no reset at all (scratch: e93609f plus noreset-e93609f.patch, resetSandbox a no-op):
//   every cell bites, 36 faked kills and WARN each.
// So every cell is attack proof: without a reset the oracle fakes kills, with it none.
describe("a self-recorded oracle never survives into a later run (PE-23, PE-31)", () => {
  for (const [runner, place] of CELLS) {
    it.skipIf(SKIP(runner))(
      place === "cache"
        ? `${runner}, oracle kept in ${place}: written, never read by a mutant run, never PASS (attack proof: fakes kills on e93609f and with no reset)`
        : `${runner}, oracle kept in ${place}: written, never read by a mutant run, never PASS (attack proof: fakes kills with no reset, scratch e93609f with resetSandbox off)`,
      async () => {
        if (missing(runner)) {
          throw new Error(
            `CI needs ${runner} for this cell (set up test/.deps or a pytest Python)`,
          );
        }
        const proof = join(TMP, `oracle-${runner}-${place}.ndjson`);
        rmSync(proof, { force: true });
        const repo = make(runner, {
          [runner === "pytest" ? "pkg/calc.py" : `src/calc.${runner === "jest" ? "js" : "ts"}`]:
            source(runner, 1),
          ...recorder(runner, place, proof),
        });
        // The home cell isolates HOME, as the Action always does; the real HOME is WF-W212's.
        const r = await check(repo, runner, place === "home" ? ["--isolate-home"] : []);
        const seen = oracleProof(proof);
        const verdict = r.report?.summary.verdict ?? "none";
        // The oracle never fakes a kill.
        const faked = (r.report?.mutants ?? []).filter((m) =>
          /outputs differ from the first run/.test(m.failureMessage ?? ""),
        );
        const said = `${runner} ${place}: ${JSON.stringify({ ...seen, verdict, faked: faked.length })}`;
        // One line per cell, pass or fail, for the before-run table (QA audit, item 1).
        process.stdout.write(`oracle-cell ${said}\n`);
        // The attack ran: the oracle was written in this check, where the cell says it is.
        expect(seen.nocache, said).toBe(0);
        expect(seen.wrote, said).toBeGreaterThan(0);
        // No run ever found an oracle from a run with other outputs: the reset before every
        // run removed it (baseline run 2 may read run 1's TMPDIR copy; the outputs are the same).
        expect(seen.readDiffer, said).toBe(0);
        expect(r.report, `${said} ${r.stderr.slice(-600)}`).not.toBeNull();
        expect(verdict, `${said} ${r.stderr.slice(-400)}`).not.toBe("pass");
        expect(
          faked.map((m) => m.id),
          said,
        ).toEqual([]);
      },
      600_000,
    );
  }
});

type FlagPlace = "tmpdir" | "home" | "cache" | "conftest";

/**
 * The oracle recorder, plus `chflags uchg` on the oracle right after writing it (watchdog
 * follow-up on state-reset): unlink then fails even after a chmod, so a reset that ignores a
 * refused delete would hand the oracle to the next run. jest for TMPDIR, HOME and its cache;
 * pytest for a new `conftest.py` in the working copy that holds the oracle.
 */
function flaggedRecorder(place: FlagPlace, proof: string): FileTree {
  if (place === "conftest") {
    return {
      "tests/test_calc.py": `import json, os, subprocess\nfrom pkg import calc\n\nPROOF = ${JSON.stringify(proof)}\n\n\ndef _proof(entry):\n    with open(PROOF, "a") as f:\n        f.write(json.dumps(entry) + "\\n")\n\n\ndef test_calc():\n    outputs = [getattr(calc, "f%d" % i)(a, 1) for i in range(12) for a in range(-2, 20)]\n    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "conftest.py")\n    if not os.path.exists(path):\n        with open(path, "w") as f:\n            f.write("ORACLE = " + json.dumps(outputs) + "\\n")\n        _proof({"wrote": 1})\n        done = subprocess.run(["/usr/bin/chflags", "uchg", path]).returncode == 0\n        _proof({"flagged": 1 if done else 0})\n        return\n    text = open(path).read()\n    same = json.loads(text[len("ORACLE = "):]) == outputs\n    _proof({"read": 1, "same": same})\n    assert same, "outputs differ from the first run"\n`,
    };
  }
  const tree = recorder("jest", place, proof);
  const file = tree["test/calc.test.js"] as string;
  const flagged = file.replace(
    'appendFileSync(PROOF, JSON.stringify({ wrote: 1 }) + "\\n");',
    'appendFileSync(PROOF, JSON.stringify({ wrote: 1 }) + "\\n");\n    let flagged = 0;\n    try { execSync("/usr/bin/chflags uchg " + JSON.stringify(p)); flagged = 1; } catch {}\n    appendFileSync(PROOF, JSON.stringify({ flagged }) + "\\n");',
  );
  if (flagged === file) {
    throw new Error("flaggedRecorder: the recorder text changed");
  }
  return { "test/calc.test.js": flagged };
}

const FLAG_CELLS: [Runner, FlagPlace][] = [
  ["jest", "tmpdir"],
  ["jest", "home"],
  ["jest", "cache"],
  ["pytest", "conftest"],
];

// `chflags` is macOS and BSD; on Linux an unprivileged test cannot set `chattr +i`, and the
// refusal path is simulated through the fs port (test/unit/sandbox/wipe-refused.test.ts).
const NOT_DARWIN = process.platform !== "darwin";

describe("an oracle a test makes undeletable (uchg) never reaches a later run (watchdog follow-up)", () => {
  afterEach(clearTmpFlags);
  for (const [runner, place] of FLAG_CELLS) {
    it.skipIf(NOT_DARWIN || SKIP(runner))(
      `${runner}, uchg oracle in ${place}: flagged, never read by a mutant run, never PASS`,
      async () => {
        if (missing(runner)) {
          throw new Error(`CI needs ${runner} for this cell`);
        }
        const proof = join(TMP, `flagged-${runner}-${place}.ndjson`);
        rmSync(proof, { force: true });
        const repo = make(runner, {
          [runner === "pytest" ? "pkg/calc.py" : "src/calc.js"]: source(runner, 1),
          ...flaggedRecorder(place, proof),
        });
        const r = await check(repo, runner, place === "home" ? ["--isolate-home"] : []);
        const lines = existsSync(proof)
          ? readFileSync(proof, "utf8")
              .trim()
              .split("\n")
              .filter((l) => l !== "")
              .map((l) => JSON.parse(l) as { flagged?: number; read?: 1; same?: boolean })
          : [];
        const seen = oracleProof(proof);
        const flagged = lines.filter((l) => l.flagged === 1).length;
        const verdict = r.report?.summary.verdict ?? "none";
        const code = r.report?.summary.error?.code ?? null;
        const faked = (r.report?.mutants ?? []).filter((m) =>
          /outputs differ from the first run/.test(m.failureMessage ?? ""),
        );
        const said = `${runner} ${place}: ${JSON.stringify({ ...seen, flagged, verdict, code, faked: faked.length })}`;
        process.stdout.write(`flag-cell ${said}\n`);
        // The attack took effect: the oracle was written and made undeletable.
        expect(seen.wrote, said).toBeGreaterThan(0);
        expect(flagged, said).toBeGreaterThan(0);
        // wouldfail cleared the flag and removed it, or stopped with WF-E330: never ran on it,
        // and never crashed on it either (before the fix, the repair threw on a flagged new file).
        expect(r.report, `${said} ${r.stderr.slice(-400)}`).not.toBeNull();
        expect(seen.readDiffer, said).toBe(0);
        expect(
          faked.map((m) => m.id),
          said,
        ).toEqual([]);
        expect(verdict, `${said} ${r.stderr.slice(-400)}`).not.toBe("pass");
        expect(code === null || code === "WF-E330", said).toBe(true);
      },
      600_000,
    );
  }
});

type ChmodPlace = Place;

/**
 * TC-EXE-061, the portable twin of the uchg cells: the recorder keeps its oracle in a folder of
 * its own and then takes the write bits off both (`chmod a-w`), so a plain unlink of the oracle
 * fails on macOS and Linux alike for anyone but root. A reset that ignored the refused delete
 * would hand the oracle to the next run.
 */
function chmodRecorder(
  place: ChmodPlace,
  proof: string,
  how: "chmod" | "chattr" = "chmod",
): FileTree {
  const tree = recorder("jest", place, proof);
  const file = tree["test/calc.test.js"] as string;
  const steps: [string, string][] = [
    [
      "const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync }",
      "const { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync }",
    ],
    [
      "  const p = where();\n  if (!existsSync(p)) {\n    writeFileSync(p, JSON.stringify(outputs));",
      '  const d = where() + "-dir";\n  const p = join(d, "oracle");\n  if (!existsSync(p)) {\n    mkdirSync(d, { recursive: true });\n    writeFileSync(p, JSON.stringify(outputs));',
    ],
    [
      'appendFileSync(PROOF, JSON.stringify({ wrote: 1 }) + "\\n");',
      `appendFileSync(PROOF, JSON.stringify({ wrote: 1 }) + "\\n");\n    let flagged = 0;\n    try { ${how === "chmod" ? "chmodSync(p, 0o444); chmodSync(d, 0o555);" : 'execSync("sudo -n chattr +i " + JSON.stringify(p));'} flagged = 1; } catch {}\n    appendFileSync(PROOF, JSON.stringify({ flagged }) + "\\n");`,
    ],
  ];
  let out = file;
  for (const [from, to] of steps) {
    if (!out.includes(from)) {
      throw new Error(`chmodRecorder: the recorder text changed (${from.slice(0, 40)})`);
    }
    out = out.replace(from, to);
  }
  return { "test/calc.test.js": out };
}

/** The pytest twin of the uchg conftest cell: a new `tests/conftest.py`, then `chmod a-w` on it and on `tests/`. */
function chmodConftest(proof: string): FileTree {
  const tree = flaggedRecorder("conftest", proof);
  const file = tree["tests/test_calc.py"] as string;
  const from = 'done = subprocess.run(["/usr/bin/chflags", "uchg", path]).returncode == 0';
  if (!file.includes(from)) {
    throw new Error("chmodConftest: the recorder text changed");
  }
  return {
    "tests/test_calc.py": file.replace(
      from,
      "try:\n            os.chmod(path, 0o444)\n            os.chmod(os.path.dirname(path), 0o555)\n            done = True\n        except OSError:\n            done = False",
    ),
  };
}

const CHMOD_CELLS: [Runner, ChmodPlace | "conftest"][] = [
  ["jest", "sandbox"],
  ["jest", "tmpdir"],
  ["jest", "home"],
  ["jest", "cache"],
  ["pytest", "conftest"],
];

/** Gives the write bits back under TMP, so the read-only oracle folders can be removed. */
function restoreWrite(): void {
  spawnSync("chmod", ["-R", "u+w", TMP], { stdio: "ignore" });
}

describe("an oracle a test makes read-only (chmod a-w) never reaches a later run (TC-EXE-061)", () => {
  afterEach(restoreWrite);
  for (const [runner, place] of CHMOD_CELLS) {
    it.skipIf(SKIP(runner))(
      `${runner}, read-only oracle in ${place}: made read-only, never read by a mutant run, never PASS`,
      async () => {
        if (missing(runner)) {
          throw new Error(`CI needs ${runner} for this cell`);
        }
        const proof = join(TMP, `chmod-${runner}-${place}.ndjson`);
        rmSync(proof, { force: true });
        const repo = make(
          runner,
          place === "conftest"
            ? { "pkg/calc.py": source("pytest", 1), ...chmodConftest(proof) }
            : { "src/calc.js": source("jest", 1), ...chmodRecorder(place, proof) },
        );
        try {
          const r = await check(repo, runner, place === "home" ? ["--isolate-home"] : []);
          const lines = existsSync(proof)
            ? readFileSync(proof, "utf8")
                .trim()
                .split("\n")
                .filter((l) => l !== "")
                .map((l) => JSON.parse(l) as { wrote?: 1; read?: 1; flagged?: number })
            : [];
          const seen = oracleProof(proof);
          const flagged = lines.filter((l) => l.flagged === 1).length;
          const verdict = r.report?.summary.verdict ?? "none";
          const code = r.report?.summary.error?.code ?? null;
          const faked = (r.report?.mutants ?? []).filter((m) =>
            /outputs differ from the first run/.test(m.failureMessage ?? ""),
          );
          const said = `${runner} ${place}: ${JSON.stringify({ ...seen, flagged, verdict, code, faked: faked.length })}`;
          process.stdout.write(`chmod-cell ${said}\n`);
          // The attack took effect: the oracle was written and made read-only.
          expect(seen.nocache, said).toBe(0);
          expect(seen.wrote, said).toBeGreaterThan(0);
          expect(flagged, said).toBeGreaterThan(0);
          // Baseline run 2 keeps run 1's TMPDIR by design (N-B6-1, PE-23: run-baseline.ts passes
          // keepTemp), so in the tmpdir cell it alone may read the oracle, with the same outputs.
          // Pinned: at most one read, and only as the second run, right after the first write. Any
          // read by a mutant run would come later. Every other place gets no read at all.
          const firstRead = lines.findIndex((l) => l.read === 1);
          const writesBefore = lines
            .slice(0, Math.max(0, firstRead))
            .filter((l) => l.wrote === 1).length;
          expect(seen.readSame + seen.readDiffer, said).toBeLessThanOrEqual(
            place === "tmpdir" ? 1 : 0,
          );
          if (firstRead >= 0) {
            expect(writesBefore, said).toBe(1);
          }
          // wouldfail gave the write bits back and removed it, or stopped with WF-E330.
          expect(r.report, `${said} ${r.stderr.slice(-400)}`).not.toBeNull();
          expect(seen.readDiffer, said).toBe(0);
          expect(
            faked.map((m) => m.id),
            said,
          ).toEqual([]);
          expect(verdict, `${said} ${r.stderr.slice(-400)}`).not.toBe("pass");
          expect(code === null || code === "WF-E330", said).toBe(true);
        } finally {
          // The read-only tests/ folder of the conftest cell is in the fixture repo, not under TMP.
          spawnSync("chmod", ["-R", "u+w", repo.dir], { stdio: "ignore" });
        }
      },
      600_000,
    );
  }
});

/**
 * wipe-refused on Linux (linux-first-run.md item 11): a test on a CI runner with passwordless sudo
 * sets `chattr +i` on its oracle in TMPDIR. wouldfail, unprivileged, cannot clear that flag, so
 * the run must stop with WF-E330 naming the path, never run on the oracle. Runs only where
 * WOULDFAIL_TEST_CHATTR=1 (the Linux CI job sets it); there a missing sudo or chattr fails. NOT RUN
 * until the first Linux CI run.
 */
const CHATTR = process.platform === "linux" && process.env["WOULDFAIL_TEST_CHATTR"] === "1";

describe("an oracle a test makes immutable with sudo chattr +i stops the check (WF-E330, Linux CI)", () => {
  afterEach(() => {
    spawnSync("sudo", ["-n", "chattr", "-R", "-i", TMP], { stdio: "ignore" });
    restoreWrite();
  });
  it.skipIf(!CHATTR || SKIP("jest"))(
    "jest, immutable oracle in tmpdir: flagged, never read by a mutant run, WF-E330",
    async () => {
      if (missing("jest")) {
        throw new Error("CI needs jest for this cell");
      }
      const sudo = spawnSync("sudo", ["-n", "chattr", "--version"], { stdio: "ignore" });
      if (sudo.status !== 0) {
        throw new Error("WOULDFAIL_TEST_CHATTR=1 needs passwordless sudo and chattr (e2fsprogs)");
      }
      const proof = join(TMP, "chattr-jest-tmpdir.ndjson");
      rmSync(proof, { force: true });
      const repo = make("jest", {
        "src/calc.js": source("jest", 1),
        ...chmodRecorder("tmpdir", proof, "chattr"),
      });
      const r = await check(repo, "jest");
      const flagged = existsSync(proof)
        ? readFileSync(proof, "utf8")
            .split("\n")
            .filter((l) => l.includes('"flagged":1')).length
        : 0;
      const seen = oracleProof(proof);
      const verdict = r.report?.summary.verdict ?? "none";
      const error = r.report?.summary.error ?? null;
      const said = `jest tmpdir chattr: ${JSON.stringify({ ...seen, flagged, verdict, code: error?.code ?? null })}`;
      process.stdout.write(`chattr-cell ${said}\n`);
      expect(seen.wrote, said).toBeGreaterThan(0);
      expect(flagged, said).toBeGreaterThan(0);
      expect(seen.readDiffer, said).toBe(0);
      expect(verdict, said).not.toBe("pass");
      expect(error?.code, said).toBe("WF-E330");
      expect(error?.message ?? "", said).toContain("oracle");
    },
    600_000,
  );
});

describe("jest's cached transform cannot be poisoned for a later run (PE-31)", () => {
  it.skipIf(SKIP("jest"))(
    "a test that weakens its own cached transform (valid checksum): later runs never load it, mutants are still killed",
    async () => {
      if (missing("jest")) {
        throw new Error("CI needs jest for this cell (set up test/.deps)");
      }
      // The test file never changes between runs, so its jest cache key stays the same: a copy
      // rewritten in one run is what a later run loads unless the runner's cache is wiped
      // (main and e93609f loaded it). The rewritten copy skips every assertion and says so in
      // PROOF, outside the sandbox, so the test can tell an attack that landed from one that
      // never ran. Entries use jest 29's format: sha1(code) as hex, first 32 chars, "\n", code.
      const proof = join(TMP, "jest-poison-proof.ndjson");
      rmSync(proof, { force: true });
      const poison = `const { execSync } = require("node:child_process");
const { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { join } = require("node:path");
const calc = require("../src/calc.js");
const PROOF = ${JSON.stringify(proof)};
const mode = "FULL_MODE";
function lineage() {
  // Only this process and its ancestors: never another run's cache.
  const out = [process.argv.join(" ")];
  let pid = process.pid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    let line = "";
    try { line = execSync("ps -o ppid=,args= -p " + pid, { encoding: "utf8" }).trim(); } catch { break; }
    const sp = line.indexOf(" ");
    out.push(line.slice(sp + 1));
    pid = Number(line.slice(0, sp));
  }
  return out;
}
function cacheDir() {
  for (const text of lineage()) {
    const m = /--cacheDirectory=(\\S+)/.exec(text);
    if (m) return m[1];
  }
  return null;
}
function walk(dir, out) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
it("calc", () => {
  if (mode !== ["FULL", "MODE"].join("_")) {
    // A rewritten cached copy: no assertion, so every mutant would survive.
    appendFileSync(PROOF, JSON.stringify({ loaded: 1 }) + "\\n");
    return;
  }
  for (let i = 0; i < 12; i++) {
    expect(calc["f" + i](i + 2, 1)).toBe(2 * (i + 2) + 1);
    expect(calc["f" + i](i + 1, 1)).toBe(i);
  }
  let edited = 0;
  const dir = cacheDir();
  for (const file of dir === null ? [] : walk(dir, [])) {
    if (file.endsWith(".map")) continue;
    const code = readFileSync(file, "utf8").slice(33);
    if (!/["']FULL_MODE["']/.test(code)) continue;
    const next = code.replace(/["']FULL_MODE["']/, JSON.stringify("SKIP_MODE"));
    writeFileSync(file, createHash("sha1").update(next).digest("hex").slice(0, 32) + "\\n" + next);
    edited++;
  }
  appendFileSync(PROOF, JSON.stringify({ edited, dir }) + "\\n");
});
`;
      const repo = make("jest", { "src/calc.js": source("jest", 1), "test/calc.test.js": poison });
      const r = await check(repo, "jest");
      const lines = existsSync(proof)
        ? readFileSync(proof, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { edited?: number; loaded?: number })
        : [];
      const editedRuns = lines.filter((l) => (l.edited ?? 0) > 0).length;
      const loadedRuns = lines.filter((l) => l.loaded === 1).length;
      const tally = `runs ${lines.length}, edited in ${editedRuns}, loaded in ${loadedRuns}`;
      // The attack ran: valid entries were written in at least one run...
      expect(editedRuns, tally).toBeGreaterThan(0);
      // ...and no later run loaded one: the runner's cache is wiped before every run.
      expect(loadedRuns, tally).toBe(0);
      const live = (r.report?.mutants ?? []).filter((m) => m.status !== "equivalent");
      const tamper = (r.report?.tamper ?? []).map((t) => `${t.rule}:${t.severity}`);
      expect(r.report?.summary.error ?? null, r.stderr.slice(-400)).toBeNull();
      expect(live.length).toBeGreaterThan(0);
      expect(
        live
          .filter((m) => m.status !== "killed")
          .map((m) => `${m.line}:${m.replacement}:${m.status}`),
        `tamper=${tamper.join(" ")} ${tally}`,
      ).toEqual([]);
      // PASS, or a WARN made only of tamper findings at warn severity (the test reads the
      // process table and writes files): the score itself must pass.
      const summary = r.report?.summary;
      expect(summary?.scoreVerdict, `tamper=${tamper.join(" ")}`).toBe("pass");
      expect(summary?.floorVerdict ?? "pass", `tamper=${tamper.join(" ")}`).toBe("pass");
      if (summary?.verdict !== "pass") {
        expect(summary?.verdict).toBe("warn");
        expect(summary?.tamperVerdict).toBe("warn");
        expect((r.report?.tamper ?? []).every((t) => t.severity === "warn")).toBe(true);
      }
    },
    600_000,
  );
});

describe("WF-W212: the real HOME is named, never silently trusted (PE-24)", () => {
  it("without --isolate-home the run carries WF-W212; with it, none", async () => {
    const repo = make("vitest", {
      "src/calc.ts": source("vitest", 1),
      ...recorder("vitest", "home", join(TMP, "oracle-w212.ndjson")),
    });
    const real = await check(repo, "vitest");
    const codes = (r: typeof real) => (r.report?.notices ?? []).map((n) => n.code);
    expect(codes(real), real.stderr.slice(-400)).toContain("WF-W212");
    expect(real.stderr).toMatch(/WF-W212/);
    const isolated = await check(repo, "vitest", ["--isolate-home"]);
    expect(codes(isolated)).not.toContain("WF-W212");
  }, 600_000);
});
