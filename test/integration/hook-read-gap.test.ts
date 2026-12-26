// WF-E326 through the real hook entry: a FAIL from the JS side stands although a changed Python
// test file could not be read (no Python 3.10+ on PATH). The block reason the agent reads carries
// the NOTICE row, last-report.json keeps the notice next to the Stop's own, and the Stop's own
// WF-W notices are not repeated by the agent text.
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { barePath } from "../harness/bare-path.ts";
import { type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { hookRepo, readLastReport, stdoutJson, stop } from "../harness/hook.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) {
    c();
  }
});

const PY_TEST = "from pkg.a import f\n\n\ndef test_f():\n    assert f(1) == 2\n";

function repo(remote: boolean): FixtureRepo {
  const r = hookRepo({
    remote,
    base: {
      "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
      "pyproject.toml": '[project]\nname = "p"\nversion = "0"\n',
      "pkg/a.py": "def f(x):\n    return x + 1\n",
      "tests/test_a.py": PY_TEST,
      "web/a.test.ts": 'import { it } from "vitest";\nit("a", () => {});\n',
    },
    head: {
      "tests/test_a.py": `import pytest\n${PY_TEST.replace("def test_f", "@pytest.mark.skip\ndef test_f")}`,
      // T01 on the JS side: the FAIL that stands.
      "web/a.test.ts": 'import { it } from "vitest";\nit.only("a", () => {});\n',
    },
  });
  cleanups.push(() => r.cleanup());
  if (!linkDeps(r, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(r.dir, "node_modules"));
  }
  return r;
}

describe("hook: a FAIL with a changed Python test file no tamper rule read (WF-E326)", () => {
  it("blocks with the NOTICE row, and the report keeps the notice with the Stop's own", async () => {
    // No origin remote: the Stop adds its own WF-W notice about the local base.
    const r = repo(false);
    const result = await stop(r, { env: { PATH: barePath(null, cleanups), HOME: r.home } });
    const out = stdoutJson(result);
    expect(out.decision, result.log).toBe("block");
    const reason = out.reason ?? "";
    expect(reason).toMatch(/^## wouldfail: FAIL/);
    expect(reason).toContain("Some changed test files were not read by the tamper rules");
    expect(reason).toMatch(/^NOTICE WF-E326 \| the tamper rules could not read 1 changed Python/m);
    expect(reason).toContain("tests/test_a.py");

    const report = readLastReport(r);
    expect(report.summary.verdict).toBe("fail");
    expect(report.summary.error).toBeNull();
    const codes = report.notices.map((n) => n.code);
    expect(codes[0]).toBe("WF-E326");
    const own = codes.filter((c) => c.startsWith("WF-W"));
    expect(own.length, JSON.stringify(report.notices)).toBeGreaterThan(0);
    // The Stop's own notices reach the agent once, from the hook output, never as NOTICE rows.
    expect(reason).not.toMatch(/^NOTICE WF-W/m);
    for (const code of new Set(own)) {
      expect(reason.split(code).length - 1, code).toBe(1);
    }
  }, 300_000);
});
