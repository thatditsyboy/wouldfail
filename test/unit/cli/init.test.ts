// `wouldfail init`: CI setup, config, flag handling and file safety (R17, R24, M-20, R-PM3,
// TC-INI-001, 004, 005, 018, 019, 021, 027, N-PM-8). Agent setup is in init-agents.test.ts.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { helpText, initHelpText } from "../../../src/cli/help.ts";
import { configText, versionedSchemaUrl } from "../../../src/cli/init/config.ts";
import { renderDiff } from "../../../src/cli/init/diff.ts";
import { renderBadgeWorkflow, renderWorkflow } from "../../../src/cli/init/github.ts";
import { parseGithubRemote, safeBranch } from "../../../src/cli/init/repo.ts";
import { parseJsonc } from "../../../src/config/jsonc.ts";
import { validateConfig } from "../../../src/config/validate.ts";
import { VERSION } from "../../../src/core/version.ts";
import { FR103 } from "../../harness/diagnostics.ts";
import { createFixture, type Fixture, repoFile } from "./init-fixture.ts";

const WORKFLOW = ".github/workflows/wouldfail.yml";
const BADGE = ".github/workflows/wouldfail-badge.yml";
const DEV_PIN = `thatditsyboy/wouldfail-action@${"0".repeat(40)} # v${VERSION}`;
const GITHUB = { remote: "git@github.com:acme/api.git", originHead: "refs/remotes/origin/trunk" };

let fx: Fixture;
beforeEach(() => {
  fx = createFixture();
});
afterEach(() => fx.cleanup());

describe("init --github (Template A)", () => {
  it("TC-INI-001 writes Template A with the action pinned and prints the path", () => {
    const result = fx.run(["init", "--github"], { git: GITHUB });
    expect(result.code).toBe(0);
    const text = fx.read(WORKFLOW) ?? "";
    expect(text).toBe(
      repoFile("templates/wouldfail.yml").replaceAll(
        "thatditsyboy/wouldfail-action@<SHA> # v<VERSION>",
        DEV_PIN,
      ),
    );
    expect(text).not.toMatch(/<SHA>|<VERSION>|<DEFAULT_BRANCH>/);
    expect(text).not.toMatch(/gate-mode/);
    // P9-D4: no `labeled` trigger at v0.1.0; the override label arrives in v0.1.x.
    expect(text).not.toMatch(/\blabeled\b/);
    for (const line of [
      "permissions: {}",
      "types: [opened, synchronize, reopened]",
      "persist-credentials: false",
      "fetch-depth: 0",
      `ref: ${"$"}{{ github.event.pull_request.head.sha }}`,
      "mode: analyze",
      "mode: report",
    ]) {
      expect(text).toContain(line);
    }
    expect(result.stdout).toContain(`created      ${WORKFLOW}`);
    // A development build pins no release, and says so (REL-12).
    expect(result.stderr).toContain("this development build pins no released wouldfail-action");
    expect(fx.calls).toEqual([]);
  });

  it("TC-INI-001 a release build pins the action commit and its version", () => {
    const pin = { sha: "a".repeat(40), version: "0.1.0" };
    const text = renderWorkflow(pin, "0.1.0");
    const uses = text.split("\n").filter((line) => line.includes("wouldfail-action@"));
    expect(uses).toHaveLength(3);
    for (const line of uses) {
      expect(line).toMatch(/uses: thatditsyboy\/wouldfail-action@a{40} # v0\.1\.0$/);
    }
  });

  it("N-PM-8 prints the CODEOWNERS line, the authority caveat and the required check", () => {
    const result = fx.run(["init", "--github"], { git: GITHUB });
    expect(result.stdout).toContain(".github/workflows/** @acme");
    expect(result.stdout).toMatch(/authoritative only when changes to \.github\/workflows\/\*\*/);
    expect(result.stdout).toContain("code-owner");
    expect(result.stdout).toContain('"wouldfail / analyze"');
    expect(result.stdout).toContain("observes by default");
    const noRemote = fx.run(["init", "--github", "--force"], { git: {} });
    expect(noRemote.stdout).toContain(".github/workflows/** @<owner-or-team>");
  });

  it("TC-INI-004 never overwrites without --force; --force overwrites", () => {
    fx.write(WORKFLOW, "name: mine\n");
    const kept = fx.run(["init", "--github"], { git: GITHUB });
    expect(kept.code).toBe(0);
    expect(fx.read(WORKFLOW)).toBe("name: mine\n");
    expect(kept.stdout).toContain(
      `skipped      ${WORKFLOW} (it exists; pass --force to overwrite)`,
    );
    const forced = fx.run(["init", "--github", "--force"], { git: GITHUB });
    expect(forced.code).toBe(0);
    expect(fx.read(WORKFLOW)).toContain("name: wouldfail");
    expect(forced.stdout).toContain(`updated      ${WORKFLOW}`);
    const again = fx.run(["init", "--github"], { git: GITHUB });
    expect(again.stdout).toContain(`unchanged    ${WORKFLOW}`);
  });
});

describe("init --badge (Template C)", () => {
  const SNIPPET =
    "[![test strength](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/acme/api/wouldfail-data/badge.json)](https://github.com/thatditsyboy/wouldfail/blob/main/docs/reading-the-report.md#badge)";

  it.each([
    ["git@github.com:acme/api.git"],
    ["https://github.com/acme/api.git"],
    ["https://github.com/acme/api"],
    ["ssh://git@github.com/acme/api.git"],
  ])(
    "TC-INI-005 writes Template C on the real default branch and prints the snippet (%s)",
    (remote) => {
      fx.write("README.md", "# api\n");
      const result = fx.run(["init", "--badge"], { git: { ...GITHUB, remote } });
      expect(result.code).toBe(0);
      const text = fx.read(BADGE) ?? "";
      expect(text).toContain("  push:\n    branches: [trunk]\n");
      expect(text).toBe(
        repoFile("templates/wouldfail-badge.yml")
          .replaceAll("thatditsyboy/wouldfail-action@<SHA> # v<VERSION>", DEV_PIN)
          .replace("<DEFAULT_BRANCH>", "trunk"),
      );
      expect(result.stdout).toContain(SNIPPET);
      expect(result.stdout).toContain("acme/api/wouldfail-data/badge.json");
      expect(result.stdout).toContain("docs/reading-the-report.md#badge");
      expect(fx.read("README.md")).toBe("# api\n");
      expect(fx.files()).toEqual([BADGE, "README.md"]);
      // The remote URL is never echoed, only the parsed slug.
      expect(result.stdout).not.toContain(remote);
    },
  );

  it("TC-INI-005 no remote or a non-GitHub remote: placeholders plus a hint", () => {
    const none = fx.run(["init", "--badge"], { git: { refs: ["refs/heads/main"] } });
    expect(none.stdout).toContain("raw.githubusercontent.com/<owner>/<repo>/wouldfail-data");
    expect(none.stdout).toContain("no `origin` remote");
    expect(fx.read(BADGE)).toContain("branches: [main]");
    const other = fx.run(["init", "--badge", "--force"], {
      git: { remote: "https://gitlab.com/acme/api.git", current: "develop" },
    });
    expect(other.stdout).toContain("<owner>/<repo>");
    expect(other.stdout).toContain("`origin` is not a GitHub remote");
    expect(fx.read(BADGE)).toContain("branches: [develop]");
  });

  it("M-20 default-branch order: origin/HEAD, origin/main, origin/master, local, current", () => {
    const cases: Array<[Parameters<Fixture["run"]>[1], string]> = [
      [{ git: { refs: ["refs/remotes/origin/master", "refs/heads/main"] } }, "master"],
      [{ git: { refs: ["refs/heads/master"], current: "feature" } }, "master"],
      [{ git: { current: "work" } }, "work"],
    ];
    for (const [options, branch] of cases) {
      fx.run(["init", "--badge", "--force"], options);
      expect(fx.read(BADGE)).toContain(`branches: [${branch}]`);
    }
    const none = fx.run(["init", "--badge", "--force"], { git: {} });
    expect(none.stderr).toContain("no default branch found");
    expect(fx.read(BADGE)).toContain("branches: [main]");
  });

  it("renders a branch name only when it is safe unquoted YAML", () => {
    expect(safeBranch("release/1.x")).toBe("release/1.x");
    expect(safeBranch("a b")).toBeNull();
    expect(safeBranch("x]\non: push")).toBeNull();
    expect(safeBranch("-x")).toBeNull();
    expect(renderBadgeWorkflow(null, "1.2.3", "trunk")).toContain("# v1.2.3");
  });

  it("parses GitHub remotes and rejects everything else", () => {
    const acme = { owner: "acme", repo: "api" };
    expect(parseGithubRemote("git@github.com:acme/api.git")).toEqual(acme);
    expect(parseGithubRemote("https://github.com/acme/api")).toEqual(acme);
    expect(parseGithubRemote("https://token@github.com/acme/api.git/")).toEqual(acme);
    expect(parseGithubRemote("https://github.com/acme/my.repo")).toEqual({
      owner: "acme",
      repo: "my.repo",
    });
    for (const bad of [
      "https://gitlab.com/acme/api.git",
      "https://github.com.evil.com/acme/api",
      "https://github.com/acme",
      "https://github.com/acme/api/extra",
      "https://github.com/ac$me/api",
      "/srv/git/api.git",
    ]) {
      expect(parseGithubRemote(bad), bad).toBeNull();
    }
  });
});

describe("init --config", () => {
  it("TC-INI-021 writes commented JSONC with a versioned $schema that validates", () => {
    const result = fx.run(["init", "--config"]);
    expect(result.code).toBe(0);
    const text = fx.read("wouldfail.config.json") ?? "";
    expect(text).toBe(configText(VERSION));
    expect(text).toMatch(/^\s*\/\/ /m);
    expect(text).toContain(
      `"$schema": "https://unpkg.com/wouldfail@${VERSION}/schema/config.v1.json"`,
    );
    expect(versionedSchemaUrl("0.1.0")).toBe(
      "https://unpkg.com/wouldfail@0.1.0/schema/config.v1.json",
    );
    const raw = parseJsonc(text) as Record<string, unknown>;
    const { layer, advisories } = validateConfig(raw, "wouldfail.config.json");
    expect(advisories).toEqual([]);
    expect(layer.get("thresholds.warnBelow")).toBe(0.8);
    expect(layer.get("thresholds.failBelow")).toBe(0.6);
    // `mode` stays unset so the Action observes until the owner opts in (R23).
    expect(layer.has("mode")).toBe(false);
    expect(result.stdout).toContain("created      wouldfail.config.json");
  });

  it("refuses when pyproject.toml already holds [tool.wouldfail]", () => {
    fx.write("pyproject.toml", '[tool.wouldfail]\nmode = "gate"\n');
    const result = fx.run(["init", "--config"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("[tool.wouldfail]");
    expect(fx.read("wouldfail.config.json")).toBeNull();
  });
});

describe("init flags and common behaviour", () => {
  it("TC-INI-027 init --help lists exactly the R17 flags", () => {
    for (const argv of [
      ["init", "--help"],
      ["init", "-h"],
    ]) {
      const result = fx.run(argv);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe(initHelpText());
    }
    const flags = new Set(initHelpText().match(/--[a-z][a-z-]*/g));
    expect([...flags].sort()).toEqual(
      [
        "--agent",
        "--badge",
        "--config",
        "--dry-run",
        "--force",
        "--github",
        "--no-install",
        "--project",
      ].sort(),
    );
    // The main help and docs/cli.md carry the same list (W-39).
    expect(helpText()).toContain("Init flags (`wouldfail init`):");
    expect(helpText()).toContain("--no-install");
  });

  it("TC-INI-018 with no flag: exit 2 with a hint on a non-TTY, help on a TTY", () => {
    const piped = fx.run(["init"]);
    expect(piped.code).toBe(2);
    expect(piped.stderr).toMatch(FR103);
    expect(piped.stderr).toContain("WF-E201: init needs at least one of --github");
    const tty = fx.run(["init"], { isTty: true });
    expect(tty.code).toBe(0);
    expect(tty.stdout).toBe(initHelpText());
    expect(fx.files()).toEqual([]);
  });

  it("rejects unknown init flags, run-only flags, positionals and --claude", () => {
    const cases: Array<[string[], string]> = [
      [["init", "--githb"], "did you mean `--github`?"],
      [["init", "--format", "json"], "unknown init flag --format"],
      [["init", "--claude"], "use `--agent claude`"],
      [["init", "github"], "init takes no arguments"],
      [["init", "--project", "--github"], "--project applies only to --agent claude"],
      [["init", "--agent", ","], "--agent needs at least one name"],
    ];
    for (const [argv, text] of cases) {
      const result = fx.run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stderr).toMatch(FR103);
      expect(result.stderr).toContain(text);
    }
    expect(fx.files()).toEqual([]);
  });

  it("TC-INI-019 --dry-run prints diffs and writes nothing", () => {
    fx.write(WORKFLOW, "name: mine\n");
    const result = fx.run(["init", "--github", "--badge", "--config", "--force", "--dry-run"], {
      git: GITHUB,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("nothing was written or installed");
    expect(result.stdout).toContain(`would update ${WORKFLOW}`);
    expect(result.stdout).toContain(`would create ${BADGE}`);
    expect(result.stdout).toContain("  - name: mine");
    expect(result.stdout).toContain("  + name: wouldfail");
    expect(result.stdout).toContain("  + name: wouldfail-badge");
    expect(fx.files()).toEqual([WORKFLOW]);
    expect(fx.read(WORKFLOW)).toBe("name: mine\n");
  });

  it("writes at the repository top level from a subdirectory, with repo-relative output (R13)", () => {
    mkdirSync(join(fx.root, "packages", "api"), { recursive: true });
    const result = fx.run(["init", "--github", "--config"], {
      git: GITHUB,
      cwd: join(fx.root, "packages", "api"),
    });
    expect(result.code).toBe(0);
    expect(fx.files()).toEqual([WORKFLOW, "wouldfail.config.json"]);
    expect(`${result.stdout}${result.stderr}`).not.toContain(fx.root);
  });

  it("outside a git repository: warns and writes to the current directory", () => {
    const result = fx.run(["init", "--config"], { git: { top: null } });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("not inside a git repository");
    expect(fx.files()).toEqual(["wouldfail.config.json"]);
  });
});

describe("init never writes through a symlink (SEC-20)", () => {
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "wf-init-outside-"));
  });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));

  it("refuses a symlinked .github and writes nothing anywhere", () => {
    symlinkSync(outside, join(fx.root, ".github"));
    const result = fx.run(["init", "--github", "--config"], { git: GITHUB });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(FR103);
    expect(result.stderr).toContain(".github is a symlink");
    expect(fx.files()).toEqual([".github"]);
    expect(readdirSync(outside)).toEqual([]);
    expect(result.stderr).not.toContain(outside);
  });

  it("refuses a symlink at the target path, even with --force", () => {
    fx.write("elsewhere.json", "{}\n");
    symlinkSync(join(fx.root, "elsewhere.json"), join(fx.root, "wouldfail.config.json"));
    const result = fx.run(["init", "--config", "--force"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("wouldfail.config.json is a symlink");
    expect(fx.read("elsewhere.json")).toBe("{}\n");
  });
});

describe("dry-run diff", () => {
  it("shows a new file whole and a changed file as changed lines with context", () => {
    expect(renderDiff(null, "a\nb\n")).toEqual(["  + a", "  + b"]);
    const lines = renderDiff("1\n2\n3\n4\n5\n6\n7\n", "1\n2\n3\nX\n5\n6\n7\n");
    expect(lines).toEqual(["  ...", "    2", "    3", "  - 4", "  + X", "    5", "    6", "  ..."]);
  });
});
