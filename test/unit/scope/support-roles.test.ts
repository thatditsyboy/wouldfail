/**
 * PE-56, PE-57 (fail closed): a `tests/**` Python helper that no runner collects by name is
 * source unless tests mention it and nothing else does. Other support folders are source.
 */
import { describe, expect, it } from "vitest";
import type { DiffFile } from "../../../src/core/types.ts";
import { type ContentSource, classify, MAX_IMPORTER_READS } from "../../../src/scope/classify.ts";

const added = (path: string, untracked = false): DiffFile => ({
  path,
  oldPath: null,
  status: "added",
  mode: "100644",
  binary: false,
  changedLines: [1],
  untracked,
  invalidPath: false,
});

interface Repo {
  /** Head text of every tracked file (changed or not). */
  readonly tracked: Record<string, string>;
  /** Head text of changed files git does not track yet. */
  readonly untracked?: Record<string, string>;
  /** The search fails (git grep exit 2) or returns this many extra paths. */
  readonly search?: "fails" | number;
}

function content(repo: Repo): ContentSource {
  const all = { ...repo.tracked, ...(repo.untracked ?? {}) };
  return {
    read: (paths) =>
      new Map(
        paths.flatMap((p) => (all[p] === undefined ? [] : [[p, Buffer.from(all[p])] as const])),
      ),
    readBase: () => new Map(),
    baseSourceDirs: () => new Set([""]),
    attributes: () => ({ base: new Map(), head: new Map() }),
    mentioning: (words, options) => {
      if (repo.search === "fails") {
        return null;
      }
      const fold = (s: string) => (options?.ignoreCase === true ? s.toLowerCase() : s);
      const hits = Object.entries(repo.tracked)
        .filter(([, text]) => words.some((w) => fold(text).includes(fold(w))))
        .map(([p]) => p);
      const extra =
        typeof repo.search === "number"
          ? Array.from({ length: repo.search }, (_, i) => `docs/n${i}.md`)
          : [];
      return [...hits, ...extra];
    },
  };
}

const options = { testPatterns: null, include: ["**"], exclude: [] };
const CALC = "export function calcRate(n: number): number {\n  return n > 10 ? n * 2 : n;\n}\n";
const USE = 'import { calcRate } from "./support/calc.ts";\n';

function roleOf(repo: Repo, changed: DiffFile[], path: string) {
  return classify(changed, options, content(repo)).files.find((f) => f.path === path)?.role;
}

describe("support folders are source, as on main (PE-57)", () => {
  it.each([["test/support/calc.ts"], ["e2e/support/login.ts"], ["packages/util/test/helpers.ts"]])(
    "%s mentioned by a test only: still source",
    (path) => {
      const repo = { tracked: { [path]: CALC, "test/price.test.ts": USE } };
      expect(roleOf(repo, [added(path)], path)).toBe("source");
    },
  );
});

describe("Python helpers under tests/ (PE-56, PE-57)", () => {
  const PY = "def calc_rate(n):\n    return n * 2 if n > 10 else n\n";
  const USE_PY = "from tests.support.calc import calc_rate\n";
  const helper = "tests/support/calc.py";
  const only = { [helper]: PY, "tests/test_price.py": USE_PY };

  it("imported by a collected test only: test", () => {
    expect(roleOf({ tracked: only }, [added(helper)], helper)).toBe("test");
  });

  it("mentioned by nothing: source", () => {
    expect(roleOf({ tracked: { [helper]: PY } }, [added(helper)], helper)).toBe("source");
  });

  it.each([
    [
      "importlib with a literal",
      "pkg/price.py",
      'import importlib\ncalc = importlib.import_module("tests.support.calc")\n',
    ],
    ["__import__ with a literal", "pkg/price.py", 'calc = __import__("tests.support.calc")\n'],
    ["a plain import", "pkg/price.py", "from tests.support import calc\n"],
    ["a different case", "pkg/price.py", 'calc = importlib.import_module("tests.support.Calc")\n'],
    ["a config file", "pyproject.toml", '[tool.x]\nplugin = "tests.support.calc"\n'],
    ["a doc", "README.md", "See tests/support/calc.py.\n"],
  ])("also mentioned by %s: source", (_name, path, text) => {
    expect(roleOf({ tracked: { ...only, [path]: text } }, [added(helper)], helper)).toBe("source");
  });

  it("source to an unchanged tests/helpers/__init__.py that re-exports the helper: source", () => {
    const repo = {
      tracked: {
        "tests/helpers/__init__.py": "from .calc import calc_rate\n",
        "tests/helpers/calc.py": PY,
        "tests/test_price.py": "from tests.helpers.calc import calc_rate\n",
        "pkg/price.py": "from tests.helpers import calc_rate\n",
      },
    };
    expect(roleOf(repo, [added("tests/helpers/calc.py")], "tests/helpers/calc.py")).toBe("source");
  });

  it("a package __init__ helper: its stem is the folder name", () => {
    const repo = {
      tracked: {
        "tests/fakes/__init__.py": PY,
        "tests/test_price.py": "from tests.fakes import calc_rate\n",
        "pkg/price.py": "import tests.fakes\n",
      },
    };
    expect(roleOf(repo, [added("tests/fakes/__init__.py")], "tests/fakes/__init__.py")).toBe(
      "source",
    );
  });

  it("a chain of changed candidates: proven only when every link is test-only", () => {
    const tracked = {
      "tests/helpers/__init__.py": "from .calc import calc_rate\n",
      "tests/helpers/calc.py": PY,
      "tests/test_price.py": "from tests.helpers import calc_rate\n",
    };
    const changed = [added("tests/helpers/__init__.py"), added("tests/helpers/calc.py")];
    expect(roleOf({ tracked }, changed, "tests/helpers/calc.py")).toBe("test");
    const leaked = { ...tracked, "pkg/price.py": "from tests.helpers import calc_rate\n" };
    expect(roleOf({ tracked: leaked }, changed, "tests/helpers/__init__.py")).toBe("source");
    expect(roleOf({ tracked: leaked }, changed, "tests/helpers/calc.py")).toBe("source");
  });

  it("an untracked changed file that mentions it: source", () => {
    const repo = {
      tracked: only,
      untracked: { "pkg/price.py": 'importlib.import_module("tests.support.calc")\n' },
    };
    const changed = [added(helper), added("pkg/price.py", true)];
    expect(roleOf(repo, changed, helper)).toBe("source");
  });

  it("a failed search: source (unknown is never 'no mention')", () => {
    expect(roleOf({ tracked: only, search: "fails" }, [added(helper)], helper)).toBe("source");
  });

  it("more mentions than the cap: source", () => {
    expect(roleOf({ tracked: only, search: MAX_IMPORTER_READS }, [added(helper)], helper)).toBe(
      "source",
    );
  });

  it("a collected test file under tests/ is still test by its name", () => {
    const repo = { tracked: { "tests/test_price.py": "def test_x():\n    assert True\n" } };
    expect(roleOf(repo, [added("tests/test_price.py")], "tests/test_price.py")).toBe("test");
  });

  it("configured testPatterns: no candidates, the user's patterns decide", () => {
    const result = classify(
      [added(helper)],
      { ...options, testPatterns: ["tests/**"] },
      content({ tracked: { [helper]: PY } }),
    );
    expect(result.files.find((f) => f.path === helper)?.role).toBe("test");
  });
});
