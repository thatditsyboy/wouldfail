import { describe, expect, it } from "vitest";
import {
  parseIni,
  pytestSignals,
  pythonPackageRoot,
  readPytestConfig,
} from "../../../../src/lang/py/project.ts";

function reader(files: Readonly<Record<string, string>>) {
  return (rel: string): Buffer | null => (rel in files ? Buffer.from(files[rel] ?? "") : null);
}

describe("Python package root (TC-SCP-025)", () => {
  const exists = (set: string[]) => (rel: string) => set.includes(rel);

  it("picks the nearest marker directory, else the repo root", () => {
    const files = ["svc/api/pyproject.toml", "svc/tox.ini", "pytest.ini"];
    expect(pythonPackageRoot("svc/api/app/x.py", exists(files))).toBe("svc/api");
    expect(pythonPackageRoot("svc/other/y.py", exists(files))).toBe("svc");
    expect(pythonPackageRoot("lib/z.py", exists(files))).toBe("");
    expect(pythonPackageRoot("top.py", exists([]))).toBe("");
    expect(pythonPackageRoot("a/b/setup.cfg.py", exists(["a/setup.cfg"]))).toBe("a");
  });
});

describe("pytest settings (pythonpath for the import graph)", () => {
  it("reads pytest.ini, pyproject, tox.ini and setup.cfg in pytest's order", () => {
    const ini = "[pytest]\npythonpath = src\n    lib\n; comment\naddopts = -q\n";
    expect(readPytestConfig("", reader({ "pytest.ini": ini }))).toEqual({
      file: "pytest.ini",
      pythonpath: ["src", "lib"],
    });
    const pyproject = '[tool.pytest.ini_options]\npythonpath = ["src", "."]\n';
    expect(readPytestConfig("pkg", reader({ "pkg/pyproject.toml": pyproject }))).toEqual({
      file: "pkg/pyproject.toml",
      pythonpath: ["src", "."],
    });
    // pytest.ini wins over pyproject even when it has no pythonpath.
    expect(
      readPytestConfig("", reader({ "pytest.ini": "[pytest]\n", "pyproject.toml": pyproject })),
    ).toEqual({ file: "pytest.ini", pythonpath: [] });
    expect(
      readPytestConfig("", reader({ "tox.ini": "[tox]\n[pytest]\npythonpath=lib\n" })),
    ).toEqual({
      file: "tox.ini",
      pythonpath: ["lib"],
    });
    expect(
      readPytestConfig(
        "",
        reader({ "setup.cfg": "[metadata]\nname=x\n[tool:pytest]\npythonpath: a b\n" }),
      ),
    ).toEqual({ file: "setup.cfg", pythonpath: ["a", "b"] });
    expect(
      readPytestConfig("", reader({ "pytest.toml": '[pytest]\npythonpath = ["x"]\n' })),
    ).toEqual({
      file: "pytest.toml",
      pythonpath: ["x"],
    });
    expect(readPytestConfig("", reader({ "setup.cfg": "[metadata]\n" }))).toEqual({
      file: null,
      pythonpath: [],
    });
  });

  it("treats unparseable TOML as absent", () => {
    expect(
      readPytestConfig("", reader({ "pyproject.toml": "[tool.pytest.ini_options\n" })),
    ).toEqual({
      file: null,
      pythonpath: [],
    });
  });

  it("parses INI continuation lines and comments", () => {
    const sections = parseIni("[a]\nk = 1\n  2\n# c\n[b]\nx: y\n");
    expect(sections.get("a")?.get("k")).toBe("1\n2");
    expect(sections.get("b")?.get("x")).toBe("y");
  });
});

describe("pytest detection signals, each alone (TC-SCP-022)", () => {
  const cases: [string, Record<string, string>, boolean, string[]][] = [
    [
      "ini-options",
      { "pyproject.toml": "[tool.pytest.ini_options]\naddopts = '-q'\n" },
      false,
      ["ini-options"],
    ],
    ["pytest-ini", { "pytest.ini": "[pytest]\n" }, false, ["pytest-ini"]],
    ["conftest", { "conftest.py": "" }, false, ["conftest"]],
    ["requirements", { "requirements-dev.txt": "black\npytest>=8  # tests\n" }, false, ["deps"]],
    ["requirements dir", { "requirements/test.txt": "pytest\n" }, false, ["deps"]],
    [
      "pyproject deps",
      {
        "pyproject.toml":
          '[project]\nname="x"\n[project.optional-dependencies]\ntest = ["pytest~=8.0"]\n',
      },
      false,
      ["deps"],
    ],
    [
      "dependency groups",
      { "pyproject.toml": '[dependency-groups]\ndev = ["pytest"]\n' },
      false,
      ["deps"],
    ],
    [
      "poetry group",
      { "pyproject.toml": '[tool.poetry.group.dev.dependencies]\npytest = "^8"\n' },
      false,
      ["deps"],
    ],
    ["Pipfile", { Pipfile: '[dev-packages]\npytest = "*"\n' }, false, ["deps"]],
    ["importable", {}, true, ["importable"]],
    ["nothing", { "requirements.txt": "pytest-cov-ish-name\nnotpytest\n# pytest\n" }, false, []],
  ];
  for (const [name, files, importable, expected] of cases) {
    it(name, () => {
      expect(pytestSignals("", reader(files), Object.keys(files), importable)).toEqual(expected);
    });
  }

  it("looks only at the package root's own files", () => {
    const files = { "pkg/requirements.txt": "pytest\n", "other/requirements.txt": "pytest\n" };
    expect(pytestSignals("pkg", reader(files), Object.keys(files), false)).toEqual(["deps"]);
    expect(pytestSignals("x", reader(files), Object.keys(files), false)).toEqual([]);
  });
});
