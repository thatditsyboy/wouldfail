/**
 * The test harness picks its Python from WOULDFAIL_TEST_PYTHONS alone when it is set (QA, approved
 * by the coordinator): a CI leg labelled "Python X" must not quietly run the helper or the tamper
 * facts on another interpreter found on PATH. A set variable with no working interpreter fails by
 * name, and the system /usr/bin/python3 is never run (PS-20). Fake interpreters stand in for real
 * ones: shell scripts that answer the harness's probes.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const saved = { ...process.env };
const dirs: string[] = [];

afterEach(() => {
  process.env = { ...saved };
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
  vi.resetModules();
});

/** A directory holding a fake `python3.<minor>` (and `pytest` when asked). */
function fakePython(minor: number, withPytest = true): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), `wf-fakepy-3${minor}-`));
  dirs.push(dir);
  const path = join(dir, `python3.${minor}`);
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      'case "$*" in',
      `  *importlib.metadata*) ${withPytest ? "echo 8.4.2" : "exit 1"} ;;`,
      `  *sys.version.split*) echo "3 ${minor} 3.${minor}.0 $0" ;;`,
      `  *) echo "3 ${minor} $0" ;;`,
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return { dir, path };
}

async function harness(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  vi.resetModules();
  return await import("../../harness/python.ts");
}

describe("the test harness's Python", () => {
  it("uses only WOULDFAIL_TEST_PYTHONS when it is set, never another Python on PATH", async () => {
    const listed = fakePython(13);
    const other = fakePython(11);
    const h = await harness({ WOULDFAIL_TEST_PYTHONS: listed.path, PATH: `${other.dir}:/bin` });
    expect(h.testPythons()).toEqual([listed.path]);
    expect(h.testPython()).toBe(listed.path);
  });

  it("uses only WOULDFAIL_TEST_PYTEST_PYTHONS for pytest when it is set", async () => {
    const listed = fakePython(14);
    const other = fakePython(10);
    const h = await harness({
      WOULDFAIL_TEST_PYTEST_PYTHONS: listed.path,
      WOULDFAIL_TEST_PYTHONS: undefined,
      PATH: `${other.dir}:/bin`,
    });
    expect(h.pytestPythons()).toEqual([listed.path]);
  });

  it("fails by name when WOULDFAIL_TEST_PYTHONS is set and none of it works", async () => {
    const other = fakePython(12);
    const h = await harness({
      WOULDFAIL_TEST_PYTHONS: "/nonexistent/python3.12",
      PATH: `${other.dir}:/bin`,
    });
    expect(() => h.testPythons()).toThrow(
      /WOULDFAIL_TEST_PYTHONS is set, but none of it is a working Python 3\.10\+/,
    );
  });

  it("fails by name when WOULDFAIL_TEST_PYTEST_PYTHONS is set and none of it has pytest", async () => {
    const listed = fakePython(12, false);
    const h = await harness({ WOULDFAIL_TEST_PYTEST_PYTHONS: listed.path, PATH: "/bin" });
    expect(() => h.pytestPythons()).toThrow(
      /WOULDFAIL_TEST_PYTEST_PYTHONS is set, but none of it has pytest/,
    );
  });

  it("still looks on PATH when the variable is not set", async () => {
    const other = fakePython(11);
    const h = await harness({ WOULDFAIL_TEST_PYTHONS: undefined, PATH: `${other.dir}:/bin` });
    expect(h.testPythons()).toEqual([other.path]);
  });

  it("never runs the system /usr/bin/python3 (PS-20)", async () => {
    const h = await harness({ WOULDFAIL_TEST_PYTHONS: "/usr/bin/python3", PATH: "/usr/bin:/bin" });
    expect(h.isSystemPython("/usr/bin/python3")).toBe(true);
    expect(() => h.testPythons()).toThrow(/WOULDFAIL_TEST_PYTHONS is set/);
    const unset = await harness({ WOULDFAIL_TEST_PYTHONS: undefined, PATH: "/usr/bin:/bin" });
    expect(unset.testPythons().filter((p) => unset.isSystemPython(p))).toEqual([]);
  });
});
