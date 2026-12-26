// P9-D1, P9-D2, P9-D5: the README check (TC-DOCS-001, -002, -014, -017, -026 README side).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  anchors,
  checkClaims,
  checkCopy,
  checkGif,
  checkLinks,
  checkNumbers,
  checkPlaceholders,
  checkReadme,
  checkRoadmap,
  checkStructure,
  checkWorkflow,
  registeredPlaceholders,
} from "../../../scripts/check-readme.mjs";
import { UNSHIPPED_AGENTS } from "../../../src/cli/init/agents.ts";

/** GitHub Actions' own expression syntax, kept out of a plain string literal for the linter. */
const GH_EXPR = ["$", "{{ github.sha }}"].join("");
/** The em dash the copy rules forbid, built so this file does not contain one. */
const EM_DASH = String.fromCharCode(0x2014);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "wf-readme-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const GOOD = `# wouldfail

**Find the changed lines no test would catch, and the tests a PR weakened, before you merge.**

\`\`\`sh
npx wouldfail --demo
\`\`\`

![Terminal recording of the demo](docs/assets/demo.gif)

[Static screenshot](docs/assets/demo.png) · [Text transcript](docs/demo-transcript.md)

## Try it

Run it.

## Known limits

- **Small breaks aren't real bugs.** One.
- **It is not a sandbox.** Two.
- Three.
- Four.
- Five.

## How it compares

wouldfail is not the first tool to do this.

| Area | Result |
|---|---|
| Weak lines flagged | {{CLAIM:BT-1}} |
| Time per PR | not yet measured |

## Related tools and credits

Thanks.

## What's next

**Next (target: {{FAST_FOLLOW_TARGET}}, planned for v0.1.x)**
- Hooks for GitHub Copilot, then Gemini CLI, Grok Build and OpenCode

**After that (target: {{V02_TARGET}}, planned for v0.2)**
- Hooks for Pi

Vote on the [roadmap issues](https://github.com/o/r/issues?q=label%3Aroadmap).
`;

describe("structure (TC-DOCS-001)", () => {
  it("passes a README with every required part", () => {
    expect(checkStructure(GOOD)).toEqual([]);
    expect(checkGif(GOOD)).toEqual([]);
  });

  it("fails over 350 lines, naming the count", () => {
    const long = `${GOOD}${"x\n".repeat(320)}`;
    expect(checkStructure(long)).toEqual([expect.stringMatching(/\d+ lines, more than 350/)]);
  });

  it("fails a missing section, a short limits list and a missing named limit", () => {
    const text = GOOD.replace("## Related tools and credits", "## Credits")
      .replace("- Five.\n", "")
      .replace("It is not a sandbox", "It runs as you");
    const problems = checkStructure(text).join("\n");
    expect(problems).toContain('missing section "## Related tools and credits"');
    expect(problems).toContain("has 4 items, needs 5");
    expect(problems).toContain('no "not a sandbox" item');
  });

  it("requires the tagline, the demo and the GIF on the first screen", () => {
    const text = `${"\n".repeat(30)}${GOOD}`;
    expect(checkStructure(text)).toHaveLength(3);
  });
});

describe("numbers need evidence (FR-100, TC-DOCS-002)", () => {
  it('fails "runs in 41s" with no link, naming the line', () => {
    const text = `${GOOD}\nIt runs in 41s on a laptop.\n`;
    const line = text.split("\n").indexOf("It runs in 41s on a laptop.") + 1;
    expect(checkNumbers(text)).toEqual([
      `README.md:${line}: "41s" without a link to study/ or bench/ in the same paragraph`,
    ]);
  });

  it("passes a number linked to bench/ or study/ in the same paragraph", () => {
    expect(checkNumbers("It runs in 41s\n([raw logs](bench/results/x/)).\n")).toEqual([]);
    expect(checkNumbers("73% of lines ([study](study/README.md)).\n")).toEqual([]);
  });

  it("ignores code blocks, comments and URL escapes", () => {
    expect(checkNumbers("```\n41s\n```\n<!-- 80% -->\n[x](https://a/?q=a%3Ab)\n")).toEqual([]);
  });
});

describe("claims table (TC-DOCS-014)", () => {
  it("allows placeholders before release only", () => {
    expect(checkClaims(GOOD)).toEqual([]);
    expect(checkClaims(GOOD, { release: true })).toEqual([
      expect.stringContaining('claim "{{CLAIM:BT-1}}" neither links bench/'),
    ]);
  });

  it("fails an unlinked number and passes a bench/ link", () => {
    const bad = GOOD.replace("{{CLAIM:BT-1}}", "56/58, best of the tools");
    expect(checkClaims(bad)).toHaveLength(1);
    const linked = GOOD.replace("{{CLAIM:BT-1}}", "56/58 ([data](bench/results/2027-01-10/))");
    expect(checkClaims(linked, { release: true })).toEqual([]);
  });
});

describe("copy rules (TC-DOCS-017)", () => {
  it.each([
    [`It is fast ${EM_DASH} really.`, "em dash"],
    ["A seamless setup.", "hype word"],
    ["wouldfail is the only tool that does this.", "first/only"],
    ["Nobody else checks tamper.", "nobody-else"],
    ["It type-checks mutants.", "type-check"],
    ["Full harness parity.", "parity"],
    ["Your agent says the tests pass.", "D18 opener"],
    ["TODO: fill this in.", "TODO"],
  ])("fails %j", (line, why) => {
    expect(checkCopy(`${line}\n`).join()).toContain(why);
  });

  it("allows a negated first/only and the rules inside code", () => {
    expect(
      checkCopy(`wouldfail is not the first tool.\n\`\`\`\nthe only ${EM_DASH}\n\`\`\`\n`),
    ).toEqual([]);
  });
});

describe("GIF accessibility (FR-124, TC-DOCS-026)", () => {
  it("fails empty alt text and missing companion links", () => {
    const text = GOOD.replace("[Terminal recording of the demo]", "[]").replace(
      "[Text transcript](docs/demo-transcript.md)",
      "",
    );
    expect(checkGif(text).join("\n")).toMatch(/no alt text[\s\S]*no text transcript/);
  });
});

describe("links", () => {
  const root = fixture({
    "README.md": "x",
    "docs/a.md": "# A page\n\n## What's next\n\n## Same\n\n## Same\n",
  });

  it("computes GitHub anchors, including duplicates", () => {
    expect([...anchors("# A page\n## What's next\n## Same\n## Same\n```\n# no\n```\n")]).toEqual([
      "a-page",
      "whats-next",
      "same",
      "same-1",
    ]);
  });

  it("resolves files and anchors, and skips URLs and code", () => {
    const text =
      "[a](docs/a.md#whats-next) [b](docs/a.md#same-1) [c](https://x.y/z) `[d](nope.md)`\n";
    expect(checkLinks(text, root)).toEqual({ problems: [], pending: [] });
  });

  it("fails a missing file and a missing anchor", () => {
    const { problems } = checkLinks("[a](docs/b.md) [c](docs/a.md#nope)\n", root);
    expect(problems).toEqual([
      "README.md:1: link target docs/b.md does not exist",
      "README.md:1: anchor #nope not found in docs/a.md",
    ]);
  });

  it("allows the pending demo assets until release (P9-D3)", () => {
    const text = "![gif](docs/assets/demo.gif) [t](docs/demo-transcript.md)\n";
    expect(checkLinks(text, root)).toEqual({
      problems: [],
      pending: ["docs/assets/demo.gif", "docs/demo-transcript.md"],
    });
    expect(checkLinks(text, root, { release: true }).problems).toHaveLength(2);
  });
});

describe("placeholders (P9-D1)", () => {
  const register = registeredPlaceholders(
    "# notes\n\n## Placeholder register\n\n| `{{CLAIM:BT-1}}` | x |\n| `{{VERSION}}` | y |\n\n## 5. Later\n\n`{{LATER}}`\n",
  );

  it("registers a whole family with a `:*` entry", () => {
    const family = new Set(["{{SECCMP:*}}"]);
    const files = [{ path: "docs/x.md", text: "{{SECCMP:tool:date}} {{SECCMPX}} {{SEC:a}}\n" }];
    expect(checkPlaceholders(files, family)).toEqual([
      "docs/x.md:1: {{SECCMPX}} is not in the register (scripts/placeholder-register.md)",
      "docs/x.md:1: {{SEC:a}} is not in the register (scripts/placeholder-register.md)",
    ]);
  });

  it("reads only the register section", () => {
    expect([...register]).toEqual(["{{CLAIM:BT-1}}", "{{VERSION}}"]);
  });

  it("fails an unregistered placeholder and ignores GitHub expressions", () => {
    const files = [
      { path: "README.md", text: `{{VERSION}} {{CLAIM:BT-1}}\n${GH_EXPR}\n{{LATER}}\n` },
    ];
    expect(checkPlaceholders(files, register)).toEqual([
      "README.md:3: {{LATER}} is not in the register (scripts/placeholder-register.md)",
    ]);
  });

  it("at release fails every slot, the HTML comment included", () => {
    const files = [
      {
        path: "README.md",
        text: `<!-- resolve every {{...}} -->\nok ${GH_EXPR}\n{{VERSION}}\n`,
      },
    ];
    expect(
      checkPlaceholders(files, register, { release: true }).map((p) => p.slice(0, 11)),
    ).toEqual(["README.md:1", "README.md:3"]);
  });
});

describe("workflow block equals Template A (P9-D2)", () => {
  const template = [
    "# header comment",
    "name: wouldfail",
    "jobs:",
    "  a:",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "      - uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>",
    "",
  ].join("\n");
  const block = (body: string) => `Text\n\n\`\`\`yaml\n${body}\n\`\`\`\n`;
  const ours = template.split("\n").slice(1).join("\n").trimEnd();

  it("passes with the placeholder pin or a released pin", () => {
    const placeholder = ours.replace("<SHA> # v<VERSION>", "{{SHA:action}} # v{{VERSION}}");
    expect(checkWorkflow(block(placeholder), template)).toEqual([]);
    const released = ours.replace("<SHA> # v<VERSION>", `${"a".repeat(40)} # v0.1.0`);
    expect(checkWorkflow(block(released), template)).toEqual([]);
  });

  it("fails a third-party pin that drifted, naming the line", () => {
    const drifted = ours.replace("3d3c42e5", "00000000");
    expect(checkWorkflow(block(drifted), template)).toEqual([
      expect.stringMatching(/^README\.md:8: workflow block differs from templates\/wouldfail\.yml/),
    ]);
  });

  it("fails a missing block", () => {
    expect(checkWorkflow("no yaml here\n", template)).toHaveLength(1);
  });
});

describe("What's next follows init (P9-D5)", () => {
  it("passes when every planned harness sits in its group", () => {
    expect(checkRoadmap(GOOD, UNSHIPPED_AGENTS)).toEqual([]);
  });

  it("fails a missing harness, one in the wrong group and an unplanned one", () => {
    const text = GOOD.replace(", Grok Build", "")
      .replace("- Hooks for Pi", "- Hooks for Pi and OpenCode")
      .replace("then Gemini CLI", "then Cursor, Gemini CLI");
    const problems = checkRoadmap(text, UNSHIPPED_AGENTS).join("\n");
    expect(problems).toContain("name Grok Build under **Next**");
    expect(problems).toContain("OpenCode is under **After that**");
    expect(problems).toContain("Cursor is under **Next**");
  });

  it("fails a group heading without init's wording", () => {
    const text = GOOD.replace(", planned for v0.2)", ")");
    expect(checkRoadmap(text, UNSHIPPED_AGENTS)).toEqual([
      expect.stringContaining('**After that** heading should say "planned for v0.2"'),
    ]);
  });
});

describe("this checkout", () => {
  it("passes before release; only the pending demo assets are allowed", () => {
    const { problems, pending } = checkReadme(process.cwd(), UNSHIPPED_AGENTS);
    expect(problems).toEqual([]);
    expect(pending.every((p) => p.startsWith("docs/"))).toBe(true);
  });
});
