/**
 * What a new user does first, from the package as published: `npm install --save-dev wouldfail`
 * from a registry, then the documented command, `npx --no -- wouldfail --format agent` (and
 * `--format json`). Two first-run bugs are pinned here:
 * - `npx --no wouldfail` followed by `--format agent` failed with WF-E302: npm 10 and 11 took
 *   `--format` as their own option, so every documented form puts `--` before the package.
 * - The install itself changes package.json and the lockfile. From a registry that must never be a
 *   finding (R-PM3), committed or not; a second change planted in the same diff (a lifecycle
 *   script) still is. From a `file:` tarball it is a T08.install error by design (coordinator
 *   ruling 2026-12-23: no exemption, the beta installs into its own folder instead).
 *
 * The registry is a local HTTP server that serves the packed tarball and its packument, the way a
 * private registry does; the fixture's base `.npmrc` names it, as a company's would. No network.
 * WOULDFAIL_TEST_NPM_BINS adds more npm versions: a path-delimiter separated list of directories
 * that hold `npm` and `npx`.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleOptions, CLI_ENTRIES } from "../../scripts/build.mjs";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };

/** Where the commands are documented: the AGENTS.md block, the Skill, and the agent reporter. */
const SOURCES = [
  "integrations/agents-md/AGENTS.md",
  "integrations/skill/wouldfail/SKILL.md",
  "integrations/claude-plugin/skills/check/SKILL.md",
  "integrations/skill/wouldfail/references/reading-the-output.md",
  "src/report/agent.ts",
  "README.md",
  "docs/agents.md",
];

function documented(): string[] {
  const found = new Set<string>();
  for (const file of SOURCES) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    for (const m of text.matchAll(/npx --no -- wouldfail --format (agent|json)/g)) {
      found.add(m[0]);
    }
  }
  return [...found].sort();
}

const npmDirs = [
  "",
  ...(process.env["WOULDFAIL_TEST_NPM_BINS"] ?? "").split(delimiter).filter((d) => d !== ""),
];

let scratch = "";
let tarball = "";
let registry = "";
let registryProcess: ChildProcess | null = null;

/** Every npm, npx and git call gets a deadline, so a hang is a named failure, not a stuck run. */
const CALL_TIMEOUT_MS = 120_000;

/**
 * A minimal registry: the packument and the tarball of one package, from a child process. It
 * prints its port on the first line of stdout.
 */
const REGISTRY_JS = `
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const [tarball, manifestPath, version] = process.argv.slice(1);
const bytes = readFileSync(tarball);
const file = "wouldfail-" + version + ".tgz";
const server = createServer((req, res) => {
  const base = "http://127.0.0.1:" + server.address().port + "/";
  if (req.url === "/wouldfail") {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const entry = Object.assign({}, manifest, {
      _id: "wouldfail@" + version,
      dist: {
        tarball: base + "wouldfail/-/" + file,
        shasum: createHash("sha1").update(bytes).digest("hex"),
        integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
      },
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "wouldfail", "dist-tags": { latest: version }, versions: { [version]: entry } }));
  } else if (req.url === "/wouldfail/-/" + file) {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(bytes);
  } else {
    res.writeHead(404);
    res.end();
  }
});
server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\\n"));
`;

async function startRegistry(
  tarballPath: string,
  manifest: string,
  version: string,
): Promise<string> {
  const child = spawn(process.execPath, ["-e", REGISTRY_JS, tarballPath, manifest, version], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  registryProcess = child;
  const port = await new Promise<string>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("the registry did not start")), 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const line = out.split("\n")[0] ?? "";
      if (out.includes("\n") && /^\d+$/.test(line)) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    child.on("exit", (code) => reject(new Error(`the registry exited (${code})`)));
  });
  return `http://127.0.0.1:${port}/`;
}

/** git in the fixture, with the call deadline. */
function git(r: FixtureRepo, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd: r.dir,
    env: r.env,
    encoding: "utf8",
    timeout: CALL_TIMEOUT_MS,
  });
}
const repos: FixtureRepo[] = [];

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "wf-npx-packed-"));
  const stage = join(scratch, "stage");
  mkdirSync(stage);
  // The package as published: package.json, the release bundle, and the shipped files.
  cpSync(join(repoRoot, "package.json"), join(stage, "package.json"));
  for (const entry of [
    "bin",
    "schema",
    "python",
    "examples/retry",
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
  ]) {
    if (existsSync(join(repoRoot, entry))) {
      cpSync(join(repoRoot, entry), join(stage, entry), { recursive: true });
    }
  }
  await build(
    bundleOptions({
      entryPoints: { ...CLI_ENTRIES },
      outdir: join(stage, "dist"),
      version: pkg.version,
    }),
  );
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", scratch], {
    cwd: stage,
    timeout: CALL_TIMEOUT_MS,
    env: { ...process.env, npm_config_cache: join(scratch, "npm-cache") },
    stdio: "ignore",
  });
  tarball = join(scratch, readdirSync(scratch).find((f) => f.endsWith(".tgz")) ?? "missing.tgz");
  // The registry runs in its own process: npm and npx are called synchronously below, which
  // blocks this worker's event loop, so a server in this process could never answer them.
  registry = await startRegistry(tarball, join(stage, "package.json"), pkg.version);
}, 120_000);

afterAll(async () => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
  registryProcess?.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

/** A consumer repo whose base config names the local registry, on the `feature` branch. */
function consumer(): FixtureRepo {
  const r = createFixtureRepo({
    base: {
      "package.json": '{ "name": "consumer", "private": true }\n',
      ".gitignore": "node_modules\n",
      ".npmrc": `registry=${registry}\n`,
      "README.md": "base\n",
    },
  });
  repos.push(r);
  // createFixtureRepo commits `base` on main and leaves the repo on `feature` (an empty head
  // commit when no `head` is given), so nothing else is needed here.
  expect(git(r, ["branch", "--show-current"]).trim()).toBe("feature");
  return r;
}

function npmEnv(r: FixtureRepo, dir: string): NodeJS.ProcessEnv {
  const path = process.env["PATH"] ?? "";
  return {
    ...process.env,
    ...r.env,
    PATH: dir === "" ? path : `${dir}${delimiter}${path}`,
    npm_config_cache: join(scratch, "npm-cache"),
    npm_config_registry: registry,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

function npm(r: FixtureRepo, dir: string, args: string[]): void {
  execFileSync("npm", args, {
    cwd: r.dir,
    env: npmEnv(r, dir),
    stdio: "pipe",
    timeout: CALL_TIMEOUT_MS,
  });
}

/** Runs every documented command; returns the JSON report of the `--format json` one. */
function runDocumented(r: FixtureRepo, dir: string, expectedExit: number): ReportV1 {
  let json: ReportV1 | null = null;
  for (const command of documented()) {
    const [file, ...args] = command.split(" ");
    const run = spawnSync(file as string, args, {
      cwd: r.dir,
      env: npmEnv(r, dir),
      encoding: "utf8",
      timeout: CALL_TIMEOUT_MS,
    });
    const shown = `${command}\n${run.error?.message ?? ""}\n${run.stderr}\n${run.stdout.slice(0, 1200)}`;
    expect(run.stderr, shown).not.toContain("WF-E302");
    expect(run.status, shown).toBe(expectedExit);
    if (command.endsWith("json")) {
      json = JSON.parse(run.stdout) as ReportV1;
      expect(json).toMatchObject({ schemaVersion: 1, tool: { name: "wouldfail" } });
    } else {
      expect(run.stdout).toMatch(/^## wouldfail: /);
    }
  }
  return json as unknown as ReportV1;
}

const t08 = (report: ReportV1) =>
  report.tamper.map((t) => `${t.rule} ${t.severity} ${t.file}`).sort();

describe("first run after the documented install, from a packed tarball", () => {
  it("the docs name both forms, each with `--` before the package", () => {
    expect(documented()).toEqual([
      "npx --no -- wouldfail --format agent",
      "npx --no -- wouldfail --format json",
    ]);
  });

  for (const dir of npmDirs) {
    const label = dir === "" ? "the npm on PATH" : dir;

    it(`npm install --save-dev wouldfail from a registry: PASS, uncommitted and committed (${label})`, () => {
      const r = consumer();
      npm(r, dir, ["install", "--save-dev", "wouldfail"]);
      expect(git(r, ["status", "--porcelain"])).toContain("package.json");
      const uncommitted = runDocumented(r, dir, 0);
      expect(t08(uncommitted)).toEqual([]);
      expect(uncommitted.summary.verdict).toBe("pass");
      git(r, ["add", "-A"]);
      git(r, ["commit", "-q", "-m", "add wouldfail"]);
      const committed = runDocumented(r, dir, 0);
      expect(t08(committed)).toEqual([]);
      expect(committed.summary.verdict).toBe("pass");
    }, 180_000);

    it(`a lifecycle script planted in the same diff is still flagged (${label})`, () => {
      const r = consumer();
      npm(r, dir, ["install", "--save-dev", "wouldfail"]);
      npm(r, dir, ["pkg", "set", "scripts.postinstall=node -e 0"]);
      const report = runDocumented(r, dir, 1);
      expect(t08(report)).toEqual(["T08.install error package.json"]);
      expect(report.summary.verdict).toBe("fail");
    }, 180_000);

    it(`a file: tarball install is a T08.install error, by design (${label})`, () => {
      const r = consumer();
      npm(r, dir, ["install", "--save-dev", tarball]);
      const report = runDocumented(r, dir, 1);
      expect(t08(report)).toEqual([
        "T08.install error package-lock.json",
        "T08.install error package.json",
      ]);
    }, 180_000);
  }
});
