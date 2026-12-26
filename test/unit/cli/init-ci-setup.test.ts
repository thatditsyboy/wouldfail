// DX-2 (PLAN §3.6.31): `init --github` and `init --badge` write the install steps the repository
// needs (npm, pnpm, yarn, bun, Python with uv or pip), print that plan before writing, and keep
// every third-party action pinned (REL-12).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkWorkflow } from "../../../scripts/check-actions.mjs";
import { TEMPLATE_SETUP } from "../../../src/cli/init/ci-setup.ts";
import { createFixture, type Fixture } from "./init-fixture.ts";

const WORKFLOW = ".github/workflows/wouldfail.yml";
const BADGE = ".github/workflows/wouldfail-badge.yml";
const GITHUB = { remote: "git@github.com:acme/api.git", originHead: "refs/remotes/origin/trunk" };

let fx: Fixture;
beforeEach(() => {
  fx = createFixture();
});
afterEach(() => fx.cleanup());

/** The `run:` and `uses:` lines between `precheck` and `analyze`. */
function setupLines(text: string): string[] {
  const start = text.indexOf("mode: precheck");
  const end = text.indexOf("- id: wf", start);
  return text
    .slice(start, end)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- run:") || l.startsWith("- uses:") || l.startsWith("python-"))
    .map((l) => l.replace(/@[0-9a-f]{40} # (v[\d.]+)$/, "@$1"));
}

const CASES: ReadonlyArray<{
  name: string;
  files: Record<string, string>;
  steps: string[];
  summary: RegExp;
}> = [
  {
    name: "npm with a lockfile",
    files: { "package.json": "{}", "package-lock.json": "{}" },
    steps: ["- uses: actions/setup-node@v7.2.0", "- run: npm ci"],
    summary: /Node 24 with npm: npm ci$/m,
  },
  {
    name: "npm without a lockfile",
    files: { "package.json": "{}" },
    steps: ["- uses: actions/setup-node@v7.2.0", "- run: npm install"],
    summary: /npm install \(no package-lock\.json, so not npm ci\)/,
  },
  {
    name: "pnpm",
    files: { "package.json": "{}", "pnpm-lock.yaml": "lockfileVersion: 9\n" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- run: corepack enable",
      "- run: pnpm install --frozen-lockfile",
    ],
    summary: /pnpm from Corepack: pnpm install --frozen-lockfile/,
  },
  {
    name: "yarn Berry",
    files: { "package.json": "{}", "yarn.lock": "", ".yarnrc.yml": "nodeLinker: node-modules\n" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- run: corepack enable",
      "- run: yarn install --immutable",
    ],
    summary: /yarn Berry from Corepack/,
  },
  {
    name: "yarn Classic",
    files: { "package.json": "{}", "yarn.lock": "" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- run: corepack enable",
      "- run: yarn install --frozen-lockfile",
    ],
    summary: /yarn Classic/,
  },
  {
    name: "bun",
    files: { "package.json": "{}", "bun.lock": "{}" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- uses: oven-sh/setup-bun@v2.2.0",
      "- run: bun install --frozen-lockfile",
    ],
    summary: /Bun: bun install --frozen-lockfile/,
  },
  {
    // m3: pnpm refuses --frozen-lockfile without pnpm-lock.yaml (ERR_PNPM_NO_LOCKFILE).
    name: "the packageManager field over the lockfile, with no pnpm-lock.yaml",
    files: { "package.json": '{ "packageManager": "pnpm@9.1.0" }', "package-lock.json": "{}" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- run: corepack enable",
      "- run: pnpm install --no-frozen-lockfile",
    ],
    summary: /pnpm install --no-frozen-lockfile \(no pnpm-lock\.yaml, so pnpm may write one\)/,
  },
  {
    name: "the packageManager field with its own lockfile",
    files: { "package.json": '{ "packageManager": "pnpm@9.1.0" }', "pnpm-lock.yaml": "" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- run: corepack enable",
      "- run: pnpm install --frozen-lockfile",
    ],
    summary: /pnpm from Corepack: pnpm install --frozen-lockfile$/m,
  },
  {
    // Berry turns --immutable on in CI by itself, so the opt-out is explicit.
    name: "yarn Berry with no yarn.lock",
    files: { "package.json": '{ "packageManager": "yarn@4.5.0" }' },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- run: corepack enable",
      "- run: yarn install --no-immutable",
    ],
    summary: /yarn Berry from Corepack: yarn install --no-immutable \(no yarn\.lock/,
  },
  {
    name: "yarn Classic with no yarn.lock",
    files: { "package.json": '{ "packageManager": "yarn@1.22.22" }' },
    steps: ["- uses: actions/setup-node@v7.2.0", "- run: corepack enable", "- run: yarn install"],
    summary: /yarn Classic from Corepack: yarn install \(no yarn\.lock/,
  },
  {
    name: "bun with no lockfile",
    files: { "package.json": '{ "packageManager": "bun@1.2.0" }' },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- uses: oven-sh/setup-bun@v2.2.0",
      "- run: bun install",
    ],
    summary: /Bun: bun install \(no bun\.lock, so bun may write one\)/,
  },
  {
    name: "bun with the binary bun.lockb",
    files: { "package.json": "{}", "bun.lockb": "x" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- uses: oven-sh/setup-bun@v2.2.0",
      "- run: bun install --frozen-lockfile",
    ],
    summary: /Bun: bun install --frozen-lockfile$/m,
  },
  {
    name: "Python with uv",
    files: {
      "pyproject.toml": "[project]\nname = 'x'\n",
      "uv.lock": "",
      ".python-version": "3.12\n",
    },
    steps: [
      "- uses: actions/setup-python@v7.1.0",
      "python-version-file: .python-version",
      "- uses: astral-sh/setup-uv@v10.4.2",
      "- run: uv sync",
    ],
    summary: /Python from \.python-version with uv: uv sync/,
  },
  {
    name: "Python with pip",
    files: { "pyproject.toml": "[project]\nname = 'x'\n" },
    steps: [
      "- uses: actions/setup-python@v7.1.0",
      'python-version: "3.x"',
      '- run: python -m pip install -e ".[test]" pytest',
    ],
    summary: /Python 3\.x with pip/,
  },
  {
    name: "Python from a requirements file",
    files: { "requirements-dev.txt": "pytest\n" },
    steps: [
      "- uses: actions/setup-python@v7.1.0",
      'python-version: "3.x"',
      "- run: python -m pip install -r requirements-dev.txt pytest",
    ],
    summary: /pip: python -m pip install -r requirements-dev\.txt pytest/,
  },
  {
    // m4: a pyproject.toml with only [tool.*] tables installs nothing; requirements.txt does.
    name: "Python with a tool-only pyproject.toml and requirements.txt",
    files: { "pyproject.toml": "[tool.ruff]\nline-length = 100\n", "requirements.txt": "x\n" },
    steps: [
      "- uses: actions/setup-python@v7.1.0",
      'python-version: "3.x"',
      "- run: python -m pip install -r requirements.txt pytest",
    ],
    summary: /pip: python -m pip install -r requirements\.txt pytest/,
  },
  {
    name: "Python with a buildable pyproject.toml and requirements.txt",
    files: {
      "pyproject.toml": '[build-system]\nrequires = ["poetry-core"]\n[tool.poetry]\nname = "x"\n',
      "requirements.txt": "x\n",
    },
    steps: [
      "- uses: actions/setup-python@v7.1.0",
      'python-version: "3.x"',
      '- run: python -m pip install -e ".[test]" pytest',
    ],
    summary: /pip: python -m pip install -e/,
  },
  {
    name: "Node and Python together, Node first",
    files: { "package.json": "{}", "package-lock.json": "{}", "pyproject.toml": "" },
    steps: [
      "- uses: actions/setup-node@v7.2.0",
      "- run: npm ci",
      "- uses: actions/setup-python@v7.1.0",
      'python-version: "3.x"',
      '- run: python -m pip install -e ".[test]" pytest',
    ],
    summary: /npm ci; Python 3\.x with pip/,
  },
];

describe("TC-INI-028 / DX-2: the install steps follow the repository", () => {
  it.each(CASES)("$name", ({ files, steps, summary }) => {
    for (const [path, text] of Object.entries(files)) {
      fx.write(path, text);
    }
    const result = fx.run(["init", "--github", "--badge"], { git: GITHUB });
    expect(result.code, result.stderr).toBe(0);
    for (const [path, template] of [
      [WORKFLOW, "templates/wouldfail.yml"],
      [BADGE, "templates/wouldfail-badge.yml"],
    ] as const) {
      const text = fx.read(path) ?? "";
      expect(setupLines(text), path).toEqual(steps);
      // Still a valid, pinned workflow: the REL-12 checks the repository runs on its templates.
      expect(checkWorkflow(template, text), path).toEqual([]);
    }
    // The plan comes first, before the list of written files.
    expect(result.stdout).toMatch(summary);
    expect(result.stdout.indexOf("CI install steps:")).toBeLessThan(
      result.stdout.indexOf("wouldfail init:"),
    );
  });

  it("with no package.json and no Python project the template's npm steps stay", () => {
    const result = fx.run(["init", "--github"], { git: GITHUB });
    expect(result.code).toBe(0);
    expect(fx.read(WORKFLOW)).toContain(TEMPLATE_SETUP);
    expect(result.stdout).toContain("no package.json or Python project found; edit if needed");
  });

  it("--dry-run prints the plan and writes nothing", () => {
    fx.write("package.json", "{}");
    fx.write("pnpm-lock.yaml", "");
    const result = fx.run(["init", "--github", "--dry-run"], { git: GITHUB });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("CI install steps: Node 24 with pnpm");
    expect(result.stdout).toContain("pnpm install --frozen-lockfile");
    expect(fx.read(WORKFLOW)).toBeNull();
  });
});
