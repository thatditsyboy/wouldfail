// TC-SEC-109: the single escape module is enforced by a source scan (scripts/check-source.mjs).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkEscapeBoundary } from "../../../scripts/check-source.mjs";

const BT = "`";
const tpl = (body: string) => `const x = ${BT}${body}${BT};\n`;
/** A template placeholder, built so the test source holds none itself. */
const slot = (name: string) => `$${"{"}${name}}`;

describe("TC-SEC-109: escape boundary", () => {
  it("flags `::` in a template literal anywhere in src outside render/escape", () => {
    expect(checkEscapeBoundary("src/cli/x.ts", tpl(`::warning::${slot("m")}`))).toHaveLength(1);
    expect(
      checkEscapeBoundary("src/render/escape-workflow.ts", tpl(`::warning::${slot("m")}`)),
    ).toEqual([]);
    expect(checkEscapeBoundary("scripts/x.mjs", tpl("::x"))).toEqual([]);
  });

  it("flags a backtick in a template literal in the rendering modules only", () => {
    const code = tpl(`see \\${BT}${slot("name")}\\${BT}`);
    expect(checkEscapeBoundary("src/report/markdown.ts", code)[0]).toContain(
      "src/report/markdown.ts:1",
    );
    expect(checkEscapeBoundary("src/action/comment.ts", code)).toHaveLength(1);
    expect(checkEscapeBoundary("src/config/validate.ts", code)).toEqual([]);
  });

  it("ignores comments, fixed prose and test ID separators", () => {
    const code = [
      "// a `x::y` comment",
      "/* `::` */",
      'const a = "a::b";',
      "const b = '`quoted` prose';",
      tpl(`fine ${slot("a")}`),
    ].join("\n");
    expect(checkEscapeBoundary("src/report/a.ts", code)).toEqual([]);
    expect(checkEscapeBoundary("src/runners/x.ts", 'const sep = "::";\n')).toEqual([]);
  });

  it("review m3: string literals and interpolations cannot step around the rule", () => {
    const seeded = [
      'const a = "::warning file=" + file + "::x";',
      'const b = ["::error", file].join(" ");',
      `const c = "${BT}" + name + "${BT}";`,
      tpl(`${slot('"::"')}add-mask${slot("name")}`),
      `const d = '${BT}' + name;`,
    ];
    for (const line of seeded) {
      expect(checkEscapeBoundary("src/report/agent.ts", `${line}\n`).length, line).toBeGreaterThan(
        0,
      );
    }
    // Review dm3: the legacy `##[` form, in a string or a template literal.
    for (const line of ['const f = "##[error]" + name;', tpl(`x ##[warning]${slot("name")}`)]) {
      expect(checkEscapeBoundary("src/report/agent.ts", `${line}\n`).length, line).toBeGreaterThan(
        0,
      );
    }
    expect(checkEscapeBoundary("src/cli/x.ts", 'const g = "a ##[group]b";\n')).toHaveLength(1);
    // Outside the rendering modules only a command name after "::" counts.
    expect(checkEscapeBoundary("src/cli/x.ts", 'const e = "::error";\n')).toHaveLength(1);
  });

  it("holds for the repository's own reporters", () => {
    for (const file of ["src/report/pretty.ts", "src/report/json.ts", "src/report/model.ts"]) {
      expect(checkEscapeBoundary(file, readFileSync(file, "utf8"))).toEqual([]);
    }
  });
});
