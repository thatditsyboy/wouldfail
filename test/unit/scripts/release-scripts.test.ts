// PLAN §3.6.29 P9-R1/P9-R2 and §3.6.28 P9-D2: the release helpers that release.yml runs (version
// bump, SBOM, README pins, release-pin check, the owner's pre-approval check, the build guard).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stageElsewhere } from "../../../scripts/action-release.mjs";
import { actionPin } from "../../../scripts/build.mjs";
import {
  checkCoherence,
  releaseSources,
  statedVersions,
} from "../../../scripts/check-coherence.mjs";
import { pinProblems, templateProblems } from "../../../scripts/check-release-pins.mjs";
import { fillPins, templatePins } from "../../../scripts/fill-readme-pins.mjs";
import { buildSbom, purl } from "../../../scripts/gen-sbom.mjs";
import {
  HEAVY_TEST,
  heavyCheck,
  pluginCheck,
  preflightProblems,
  tagCommit,
} from "../../../scripts/release-preflight.mjs";
import { setSkillVersion, setVersion } from "../../../scripts/set-version.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "wf-release-scripts-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const SKILL = '---\nname: wouldfail\nmetadata:\n  version: "0.0.0"\n---\n\n# body version: 0.0.0\n';

describe("set-version (R-AG7)", () => {
  it("sets every stated version, and check-coherence then passes in release mode", () => {
    const root = fixture({
      "package.json":
        '{\n  "name": "wouldfail",\n  "version": "0.0.0",\n  "devDependencies": {}\n}\n',
      "package-lock.json": `${JSON.stringify({ name: "wouldfail", version: "0.0.0", lockfileVersion: 3, packages: { "": { name: "wouldfail", version: "0.0.0" }, "node_modules/x": { version: "9.9.9" } } }, null, 2)}\n`,
      "integrations/claude-plugin/.claude-plugin/plugin.json":
        '{ "name": "wouldfail", "version": "0.0.0" }\n',
      ".claude-plugin/marketplace.json":
        '{ "name": "wouldfail", "plugins": [{ "name": "wouldfail", "source": "./x" }] }\n',
      "integrations/skill/wouldfail/SKILL.md": SKILL,
      "integrations/claude-plugin/skills/check/SKILL.md": SKILL,
    });
    const changed = setVersion(root, "0.1.0");
    expect(changed).toEqual([
      "package.json",
      "package-lock.json",
      "integrations/claude-plugin/.claude-plugin/plugin.json",
      "integrations/claude-plugin/skills/check/SKILL.md",
      "integrations/skill/wouldfail/SKILL.md",
    ]);
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
    expect(lock.packages["node_modules/x"].version).toBe("9.9.9");
    // The marketplace file has no version keys, so it is left as written.
    expect(readFileSync(join(root, ".claude-plugin/marketplace.json"), "utf8")).toContain(
      '"source": "./x"',
    );
    const shape = releaseSources(root);
    expect(shape.problems).toEqual([]);
    expect(checkCoherence([...statedVersions(root), ...shape.stated], "0.1.0")).toEqual([]);
  });

  it("changes only metadata.version in a SKILL.md and refuses a non-semver version", () => {
    expect(setSkillVersion(SKILL, "1.2.3")).toBe(
      SKILL.replace('version: "0.0.0"', 'version: "1.2.3"'),
    );
    expect(setSkillVersion("# no front matter\n", "1.2.3")).toBe("# no front matter\n");
    expect(() => setVersion(fixture({}), "1.0")).toThrow(/semver/);
  });

  it("release mode names the sources a release needs", () => {
    const root = fixture({ "package.json": '{ "version": "0.1.0" }\n' });
    expect(releaseSources(root).problems).toEqual([
      "integrations/claude-plugin/.claude-plugin/plugin.json is missing",
      ".claude-plugin/marketplace.json is missing",
      "no SKILL.md under integrations/",
    ]);
  });
});

describe("gen-sbom (REL-23)", () => {
  it("lists the bundled packages with purls and licences, deterministically", () => {
    const root = fixture({
      "node_modules/@babel/parser/package.json": '{ "version": "8.1.3", "license": "MIT" }',
      "node_modules/picomatch/package.json": '{ "version": "4.0.7", "license": "MIT" }',
    });
    const meta = (paths: string[]) =>
      ({ inputs: Object.fromEntries(paths.map((p) => [p, {}])), outputs: {} }) as never;
    const input = {
      version: "0.1.0",
      root,
      metafiles: [
        meta(["src/cli/main.ts", "node_modules/@babel/parser/lib/index.js"]),
        meta(["node_modules/picomatch/index.js", "node_modules/@babel/parser/lib/index.js"]),
      ],
      distFiles: [["dist/cli.mjs", "ab"]] as [string, string][],
    };
    const sbom = buildSbom(input);
    expect(sbom.components.map((c) => c.purl)).toEqual([
      "pkg:npm/%40babel/parser@8.1.3",
      "pkg:npm/picomatch@4.0.7",
    ]);
    expect(sbom.metadata.component.purl).toBe(purl("wouldfail", "0.1.0"));
    expect(JSON.stringify(buildSbom(input))).toBe(JSON.stringify(sbom));
    expect(JSON.stringify(sbom)).not.toMatch(/timestamp|serialNumber/);
  });
});

describe("README pins (P9-D2)", () => {
  const template = `      - uses: actions/checkout@${"a".repeat(40)} # v7.0.1\n`;
  it("fills the action pin, the version and third-party pins from Template A", () => {
    const text =
      "uses: actions/checkout@{{SHA:checkout}} # v7\nuses: x/wouldfail-action@{{SHA:action}} # v{{VERSION}}\n";
    const { text: out, problems } = fillPins({ text, template, actionSha: SHA, version: "0.1.0" });
    expect(problems).toEqual([]);
    expect(out).toBe(
      `uses: actions/checkout@${"a".repeat(40)} # v7\nuses: x/wouldfail-action@${SHA} # v0.1.0\n`,
    );
    expect(templatePins(template).get("checkout")).toBe("a".repeat(40));
  });

  it("fails on an unknown pin name, a bad SHA or a bad version", () => {
    expect(
      fillPins({ text: "{{SHA:nope}}", template, actionSha: SHA, version: "0.1.0" }).problems,
    ).toEqual(["{{SHA:nope}}: no actions/nope pin in templates/wouldfail.yml"]);
    expect(fillPins({ text: "", template, actionSha: "abc", version: "x" }).problems).toHaveLength(
      2,
    );
  });
});

describe("release pins (TC-REL-012, P9-R2)", () => {
  it("the real templates pass in release mode once the pin is filled", () => {
    expect(templateProblems(SHA, "0.1.0")).toEqual([]);
  });

  it("flags a wrong pin and the development build's zeros", () => {
    const zero = "0".repeat(40);
    const text = `uses: thatditsyboy/wouldfail-action@${zero} # v0.1.0\n`;
    expect(pinProblems("w", text, SHA, "0.1.0")).toEqual([
      `w: "thatditsyboy/wouldfail-action@${zero} # v0.1.0", expected "thatditsyboy/wouldfail-action@${SHA} # v0.1.0"`,
      "w: an all-zero development pin",
    ]);
    expect(pinProblems("w", "name: x\n", SHA, "0.1.0")).toEqual(["w: no wouldfail-action step"]);
  });

  it("a release build needs the pin, and never takes zeros", () => {
    expect(() => actionPin("0.1.0", { WOULDFAIL_RELEASE: "1" })).toThrow(/WOULDFAIL_ACTION_SHA/);
    expect(() => actionPin("0.1.0", { WOULDFAIL_ACTION_SHA: "0".repeat(40) })).toThrow(/all zeros/);
    expect(actionPin("0.1.0", {})).toBeNull();
    expect(actionPin("0.1.0", { WOULDFAIL_RELEASE: "1", WOULDFAIL_ACTION_SHA: SHA })).toEqual({
      sha: SHA,
      version: "0.1.0",
    });
  });
});

describe("release-preflight (P9-R2: npm stage approve goes last)", () => {
  it("reads the tag's commit, peeled first", () => {
    const ls = `${"b".repeat(40)}\trefs/tags/v0.1.0\n${SHA}\trefs/tags/v0.1.0^{}\n`;
    expect(tagCommit(ls, "v0.1.0")).toBe(SHA);
    expect(tagCommit(`${SHA}\trefs/tags/v0.1.0\n`, "v0.1.0")).toBe(SHA);
    expect(tagCommit("", "v0.1.0")).toBeNull();
  });

  it("passes only when the action tag resolves to the commit the package pins", () => {
    expect(preflightProblems({ expected: SHA, actual: SHA })).toEqual([]);
    expect(preflightProblems({ expected: SHA, actual: "c".repeat(40) })).toEqual([
      `thatditsyboy/wouldfail-action tag is ${"c".repeat(40)}, but the npm package pins ${SHA}`,
    ]);
    expect(preflightProblems({ expected: SHA, actual: null })).toHaveLength(1);
    expect(preflightProblems({ expected: "", actual: SHA })).toHaveLength(2);
  });

  it("runs the hook-b6 file alone with WOULDFAIL_TEST_HEAVY=1, and says so when skipped", () => {
    const calls: Array<{ cmd: string; args: string[]; env: Record<string, string> }> = [];
    const passing = heavyCheck({
      skip: false,
      run: (cmd, args, env) => {
        calls.push({ cmd, args, env });
        return 0;
      },
    });
    expect(calls).toEqual([
      {
        cmd: "npx",
        args: ["--no", "vitest", "run", HEAVY_TEST],
        env: { WOULDFAIL_TEST_HEAVY: "1" },
      },
    ]);
    expect(passing.problems).toEqual([]);
    expect(heavyCheck({ skip: false, run: () => 1 }).problems[0]).toContain("exited 1");
    expect(heavyCheck({ skip: false, run: () => null }).problems[0]).toContain("could not start");
    const skipped = heavyCheck({
      skip: true,
      run: () => {
        throw new Error("must not run");
      },
    });
    expect(skipped.problems).toEqual([]);
    expect(skipped.notes[0]).toContain("heavy check skipped (--skip-heavy)");
  });
});

describe("action dry run from another checkout path (review M5)", () => {
  it("copies the tracked tree and node_modules elsewhere and stages there with the copy's script", () => {
    const stub = [
      'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
      "const [, , , , version, , out] = process.argv;",
      "mkdirSync(out, { recursive: true });",
      'const facts = [existsSync("node_modules/x/index.js"), existsSync("untracked.txt"), process.cwd().includes("wouldfail-other-path")];',
      'writeFileSync(out + "/action-dist-" + version + ".tar.gz", "staged " + version + " " + facts.join(" "));',
    ].join("\n");
    const root = fixture({
      ".gitignore": "node_modules/\n",
      "scripts/action-release.mjs": `${stub}\n`,
      "node_modules/x/index.js": "x\n",
      "untracked.txt": "not copied\n",
    });
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", ".gitignore", "scripts/action-release.mjs"], { cwd: root });
    const work = fixture({});
    const asset = stageElsewhere({ version: "0.1.0", root, work });
    expect(asset.toString()).toBe("staged 0.1.0 true false true");
  });
});

describe("release-preflight: the Claude Code plugin route (N-SUP-6)", () => {
  const clone = () => ({ repo: "/tmp/clone", home: "/tmp/home" });
  it("fails by name when the claude binary is missing, never a skip", () => {
    const r = pluginCheck({ run: () => null, clone });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain("the claude binary is missing");
  });

  it("validates both manifests, then installs from a local clone in its own HOME", () => {
    const calls: string[] = [];
    const r = pluginCheck({
      run: (cmd, args, env) => {
        calls.push([cmd, ...args, env["HOME"] ?? ""].join(" ").trim());
        return 0;
      },
      clone,
    });
    expect(r.problems).toEqual([]);
    expect(calls[0]).toBe("claude --version");
    expect(calls.filter((c) => c.startsWith("claude plugin validate"))).toHaveLength(2);
    expect(calls).toContain("claude plugin marketplace add /tmp/clone /tmp/home");
    expect(calls).toContain("claude plugin install wouldfail@wouldfail /tmp/home");
  });

  it("names a failing step", () => {
    const r = pluginCheck({
      run: (_cmd, args) => (args[1] === "install" ? 1 : 0),
      clone,
    });
    expect(r.problems).toEqual([
      "claude plugin install wouldfail@wouldfail from the local clone failed",
    ]);
  });
});
