/**
 * The Python helper and environment probe through the TypeScript bridge, on every real
 * interpreter the harness finds (>= 3.10). Skipped when there is none.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { WouldfailError } from "../../src/core/errors.ts";
import { nodeFs } from "../../src/core/fs-port.ts";
import { spawnSyncPort } from "../../src/git/exec.ts";
import {
  findPythonAsset,
  HELPER_FILE,
  PythonHelper,
  spliceBytes,
} from "../../src/lang/py/helper.ts";
import type { PythonEnvironment } from "../../src/lang/py/interpreter.ts";
import { parseImports, parseMutants } from "../../src/lang/py/protocol.ts";
import { parseTestblocks } from "../../src/lang/py/testblocks.ts";
import { testPythons } from "../harness/python.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURES = join(ROOT, "test", "fixtures", "py");
const GOLDEN = join(ROOT, "test", "golden", "py-helper");
const HELPER = findPythonAsset(nodeFs, join(ROOT, "src", "lang", "py"), HELPER_FILE);
const pythons = testPythons();
/** QA C13: no Python skips off CI only; under CI every case fails by name. */
const SKIP_ANY_PY = pythons.length === 0 && process.env["CI"] === undefined;
function requireAnyPython(): void {
  if (pythons.length === 0) {
    throw new Error("CI needs a Python 3.10+: set WOULDFAIL_TEST_PYTHONS");
  }
}
const scratch: string[] = [];

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A probed environment for an interpreter without pytest (the bridge needs no pytest). */
function envFor(python: string): PythonEnvironment {
  const out = spawnSync(python, ["-I", "-c", "import sys; print(*sys.version_info[:3])"], {
    encoding: "utf8",
  });
  const version = out.status === 0 ? out.stdout.trim().split(" ").map(Number) : [0, 0, 0];
  return {
    python,
    version,
    implementation: "cpython",
    pytest: null,
    xdist: false,
    cov: false,
    randomly: false,
    pytestPlugins: [],
  };
}

function bridge(python: string, onSpawn?: (argv: readonly string[], cwd: string) => void) {
  return new PythonHelper({
    proc: spawnSyncPort,
    environment: envFor(python),
    helperPath: HELPER,
    cwd: temp("run-"),
    env: {},
    ...(onSpawn ? { onSpawn } : {}),
  });
}

function golden(name: string): Buffer {
  return readFileSync(join(GOLDEN, `${name}.json`));
}

const MUTANT_FIXTURES = readdirSync(FIXTURES)
  .filter((f) => f.endsWith(".py") && !f.startsWith("test_"))
  .map((f) => f.slice(0, -3));

describe.skipIf(SKIP_ANY_PY)("python helper through the bridge", () => {
  beforeEach(requireAnyPython);
  it("finds the shipped helper from the source tree", () => {
    expect(HELPER).toBe(join(ROOT, "python", HELPER_FILE));
    expect(() => findPythonAsset(nodeFs, "/", "nope.py")).toThrow(WouldfailError);
  });

  for (const python of pythons) {
    describe(python, () => {
      it("answers version with protocol 3 and every command", () => {
        const version = bridge(python).version();
        expect(version.protocol).toBe(3);
        expect(version.commands).toEqual([
          "facts",
          "imports",
          "mutants",
          "testblocks",
          "validate",
          "version",
        ]);
      });

      it("tamper facts for inline bytes, base-ref blobs included (02 §2.10)", () => {
        const facts = bridge(python).facts([
          {
            key: "base",
            name: "t.py",
            bytes: Buffer.from("def test_a():\n    assert f(1) == 2\n"),
          },
          { key: "head", name: "t.py", bytes: Buffer.from("def test_a():\n    assert f(1)\n") },
          { key: "bad", name: "b.py", bytes: Buffer.from("def (\n") },
        ]);
        const level = (key: string) => {
          const r = facts.get(key);
          return r?.kind === "ok" ? r.facts.tests[0]?.assertions[0]?.level : null;
        };
        expect([level("base"), level("head")]).toEqual([4, 1]);
        expect(facts.get("bad")).toMatchObject({ kind: "skipped", reason: "parse-error" });
      });

      it("TC-MUT-072: mutants on every fixture equal the goldens", () => {
        for (const name of MUTANT_FIXTURES) {
          const dir = temp("fx-");
          const path = join(dir, `${name}.py`);
          copyFileSync(join(FIXTURES, `${name}.py`), path);
          const source = readFileSync(path);
          const options = {
            changedLines: null,
            validate: true,
            ...(name === "skiplist" ? { skipCalls: ["metrics.*"] } : {}),
          };
          const got = bridge(python).mutants(path, source, options);
          expect(got, name).toEqual(parseMutants(golden(`mutants-${name}`), source.length));
        }
      });

      it("TC-MUT-072: imports and testblocks equal the goldens", () => {
        const root = join(temp("imp-"), "pkg");
        cpSync(join(FIXTURES, "imports"), root, { recursive: true });
        const files = (readdirSync(root, { recursive: true }) as string[])
          .filter((f) => f.endsWith(".py"))
          .map((f) => f.split("\\").join("/"))
          .sort();
        const targets = ["src/proj/core.py", "lib/util.py", "ns/part/mod.py"];
        const imports = bridge(python).imports({
          root,
          files,
          tests: files.filter((f) => /(^|\/)test_[^/]*$/.test(f)),
          targets,
          pythonpath: ["lib"],
        });
        expect(imports).toEqual(parseImports(golden("imports-tree"), targets));
        expect(imports.candidates.get("src/proj/core.py")).toEqual([
          "tests/test_util.py",
          "tests/unit/test_mod.py",
          "tests/unit/test_plain.py",
        ]);

        const sample = join(temp("tb-"), "test_sample.py");
        copyFileSync(join(FIXTURES, "test_sample.py"), sample);
        expect(bridge(python).testblocks(sample)).toEqual(
          parseTestblocks(golden("testblocks-test_sample")),
        );
      });

      it("N-W40-4: splices keep the BOM and every CRLF outside the span", () => {
        const path = join(temp("crlf-"), "crlf_bom.py");
        copyFileSync(join(FIXTURES, "crlf_bom.py"), path);
        const source = readFileSync(path);
        const result = bridge(python).mutants(path, source, { changedLines: null });
        if (result.skipped !== null) {
          throw new Error(result.detail);
        }
        expect(result.bom).toBe(true);
        for (const m of result.mutants) {
          const out = spliceBytes(source, m);
          expect(out.subarray(0, m.start).equals(source.subarray(0, m.start))).toBe(true);
          expect(
            out.subarray(out.length - (source.length - m.end)).equals(source.subarray(m.end)),
          ).toBe(true);
          expect(out.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
          expect(out.toString("latin1").split("\r\n").length).toBe(
            source.toString("latin1").split("\r\n").length,
          );
        }
      });

      it("validate reports syntax and bytecode identity", () => {
        const path = join(temp("val-"), "bytecode_equiv.py");
        copyFileSync(join(FIXTURES, "bytecode_equiv.py"), path);
        const source = readFileSync(path);
        const at = source.lastIndexOf("0 + 0") + 2; // the code, not the docstring
        expect(
          bridge(python).validate(path, [
            { start: at, end: at + 1, replacement: "-" },
            { start: at, end: at + 1, replacement: "+ +" },
            { start: at, end: at + 1, replacement: ")" },
          ]),
        ).toEqual([
          { status: "equivalent", reason: "bytecode-identical" },
          { status: "equivalent", reason: "bytecode-identical" },
          { status: "invalid", reason: "syntax" },
        ]);
      });
    });
  }

  it("TC-MUT-073 / AB-38: -I -S from a temp cwd; planted stdlib names in the repo never load", () => {
    const python = pythons[0] as string;
    const repo = temp("repo-");
    const marker = join(temp("mark-"), "pwned");
    for (const name of ["ast", "json", "tokenize", "io", "sitecustomize", "usercustomize"]) {
      writeFileSync(
        join(repo, `${name}.py`),
        `open(${JSON.stringify(marker)}, "w").write("${name}")\n`,
      );
    }
    mkdirSync(join(repo, "tests"));
    writeFileSync(
      join(repo, "tests", "ast.py"),
      `open(${JSON.stringify(marker)}, "w").write("t")\n`,
    );
    writeFileSync(join(repo, "mod.py"), "def f(a, b):\n    return a < b\n");

    // Control: without the hardening, a planted module does load.
    spawnSync(python, ["-c", "import json"], { cwd: repo, env: {} });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const spawns: { argv: readonly string[]; cwd: string }[] = [];
    const helper = new PythonHelper({
      proc: spawnSyncPort,
      environment: envFor(python),
      helperPath: HELPER,
      cwd: temp("run-"),
      // Even a hostile PYTHONPATH/PYTHONSTARTUP is ignored under -I.
      env: { PYTHONPATH: repo, PYTHONSTARTUP: join(repo, "json.py"), PYTHONHOME: repo },
      onSpawn: (argv, cwd) => spawns.push({ argv, cwd }),
    });
    const path = join(repo, "mod.py");
    const result = helper.mutants(path, readFileSync(path), { changedLines: null });
    expect(result.skipped === null && result.mutants.length).toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
    // The version check, then the file command; both hardened the same way.
    expect(spawns).toHaveLength(2);
    for (const spawn of spawns) {
      expect(spawn.argv).toEqual([python, "-I", "-S", HELPER]);
      expect(spawn.cwd.startsWith(repo)).toBe(false);
    }
  });

  it("refuses an answer whose span does not match the bytes the caller holds", () => {
    const python = pythons[0] as string;
    const path = join(temp("race-"), "m.py");
    writeFileSync(path, "def f(a, b):\n    return a < b\n");
    const stale = Buffer.from("def f(a, b):\n    return a > b\n");
    expect(() => bridge(python).mutants(path, stale, { changedLines: null })).toThrow(
      /does not match/,
    );
  });

  it("a missing interpreter is WF-E305; a crashing one is WF-E401", () => {
    const missing = new PythonHelper({
      proc: spawnSyncPort,
      environment: envFor("/nonexistent/python"),
      helperPath: HELPER,
      cwd: temp("x-"),
      env: {},
    });
    expect(() => missing.version()).toThrow(expect.objectContaining({ code: "WF-E305" }));
    const sh = new PythonHelper({
      proc: spawnSyncPort,
      environment: envFor("/bin/sh"),
      helperPath: HELPER,
      cwd: temp("x-"),
      env: {},
    });
    expect(() => sh.version()).toThrow(expect.objectContaining({ code: "WF-E401" }));
    expect(
      () =>
        new PythonHelper({
          proc: spawnSyncPort,
          environment: envFor("/bin/false"),
          helperPath: "rel.py",
          cwd: "/tmp",
          env: {},
        }),
    ).toThrow(WouldfailError);
  });
});
