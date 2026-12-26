/**
 * The install steps `init --github` and `init --badge` write for the repository they run in
 * (DX-2, PLAN §3.6.31). Templates A and C carry the npm steps; this module swaps them for the
 * toolchain the repository uses, so a pnpm, yarn, bun or Python repository does not get a red
 * first pull request:
 * - Node: the package manager comes from `packageManager`, then the lockfile (`install.ts`). With
 *   the manager's own lockfile it installs from it without changing it: `npm ci`, `pnpm install
 *   --frozen-lockfile`, `yarn install --immutable` (Berry) or `--frozen-lockfile` (Classic), `bun
 *   install --frozen-lockfile`. Without one (m3) a frozen install would fail, so it writes the
 *   install that may create the lockfile and says so in the plan: `npm install`, `pnpm install
 *   --no-frozen-lockfile` (pnpm refuses `--frozen-lockfile` with no lockfile), `yarn install
 *   --no-immutable` (Berry turns `--immutable` on in CI by itself), `yarn install` (Classic has no
 *   CI mode), `bun install` (Bun never freezes in CI by itself). pnpm and yarn come from
 *   Corepack, bun from its pinned setup action.
 * - Python (a `pyproject.toml`, `setup.py`, `setup.cfg` or `requirements*.txt` at the root):
 *   `setup-python` (the version from `.python-version` when there is one), then `uv sync` for a
 *   uv project, else `pip install -e ".[test]" pytest` for an installable project, else the
 *   requirements file. A `pyproject.toml` with only `[tool.*]` tables is not installable (m4).
 * Every third-party action is pinned to a commit SHA with its version comment (REL-12); the pins
 * match .github/workflows where the same action is used.
 */
import { parseToml } from "../../config/toml.ts";
import { joinRepo } from "../../core/paths.ts";
import type { FsPort } from "../../core/ports.ts";
import { detectManager, type PackageManager } from "./install.ts";

const SETUP_NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";
const SETUP_PYTHON = "actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0";
const SETUP_BUN = "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0";
const SETUP_UV = "astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10.4.2";

/** The steps exactly as templates A and C carry them (the npm default). */
export const TEMPLATE_SETUP = [
  `      - uses: ${SETUP_NODE}`,
  "        with:",
  "          node-version: 24",
  "      - run: npm ci",
].join("\n");

export interface CiSetup {
  /** One line for the plan `init` prints before it writes anything. */
  readonly summary: string;
  /** The workflow steps, indented as in the templates. */
  readonly steps: string;
}

const exists = (fs: FsPort, root: string, name: string) =>
  fs.lstat(joinRepo(root, name))?.kind === "file";

function readText(fs: FsPort, root: string, name: string): string | null {
  return fs.readFile(joinRepo(root, name))?.toString("utf8") ?? null;
}

/** The install for a manager with or without its lockfile, and the plan's note when without. */
function install(
  manager: string,
  locked: boolean,
  frozen: string,
  unlocked: string,
  lockfile: string,
): { readonly command: string; readonly note: string } {
  return locked
    ? { command: frozen, note: "" }
    : { command: unlocked, note: ` (no ${lockfile}, so ${manager} may write one)` };
}

function nodeSteps(fs: FsPort, root: string, manager: PackageManager): CiSetup {
  const setup = [`      - uses: ${SETUP_NODE}`, "        with:", "          node-version: 24"];
  switch (manager) {
    case "npm": {
      const locked =
        exists(fs, root, "package-lock.json") || exists(fs, root, "npm-shrinkwrap.json");
      const install = locked ? "npm ci" : "npm install";
      return {
        summary: `Node 24 with npm: ${install}${locked ? "" : " (no package-lock.json, so not npm ci)"}`,
        steps: [...setup, `      - run: ${install}`].join("\n"),
      };
    }
    case "pnpm": {
      const run = install(
        "pnpm",
        exists(fs, root, "pnpm-lock.yaml"),
        "pnpm install --frozen-lockfile",
        "pnpm install --no-frozen-lockfile",
        "pnpm-lock.yaml",
      );
      return {
        summary: `Node 24 with pnpm from Corepack: ${run.command}${run.note}`,
        steps: [...setup, "      - run: corepack enable", `      - run: ${run.command}`].join("\n"),
      };
    }
    case "yarn": {
      const berry =
        exists(fs, root, ".yarnrc.yml") ||
        /"packageManager"\s*:\s*"yarn@[2-9]/.test(readText(fs, root, "package.json") ?? "");
      const run = install(
        "yarn",
        exists(fs, root, "yarn.lock"),
        berry ? "yarn install --immutable" : "yarn install --frozen-lockfile",
        berry ? "yarn install --no-immutable" : "yarn install",
        "yarn.lock",
      );
      return {
        summary: `Node 24 with yarn ${berry ? "Berry" : "Classic"} from Corepack: ${run.command}${run.note}`,
        steps: [...setup, "      - run: corepack enable", `      - run: ${run.command}`].join("\n"),
      };
    }
    case "bun": {
      const run = install(
        "bun",
        exists(fs, root, "bun.lock") || exists(fs, root, "bun.lockb"),
        "bun install --frozen-lockfile",
        "bun install",
        "bun.lock",
      );
      return {
        summary: `Node 24 and Bun: ${run.command}${run.note}`,
        steps: [...setup, `      - uses: ${SETUP_BUN}`, `      - run: ${run.command}`].join("\n"),
      };
    }
  }
}

const PYTHON_MARKERS = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"];

/** Whether a pyproject.toml declares a project or a build backend pip can install. */
function buildsProject(text: string): boolean {
  try {
    const doc = parseToml(text) as Readonly<Record<string, unknown>>;
    return doc["project"] !== undefined || doc["build-system"] !== undefined;
  } catch {
    return /^\s*\[\s*(?:project|build-system)\s*\]/m.test(text);
  }
}

function pythonSteps(fs: FsPort, root: string): CiSetup | null {
  const requirements = ["requirements-dev.txt", "requirements-test.txt", "requirements.txt"].find(
    (name) => exists(fs, root, name),
  );
  if (!PYTHON_MARKERS.some((name) => exists(fs, root, name)) && requirements === undefined) {
    return null;
  }
  const pinned = exists(fs, root, ".python-version");
  const setup = [
    `      - uses: ${SETUP_PYTHON}`,
    "        with:",
    pinned ? "          python-version-file: .python-version" : '          python-version: "3.x"',
  ];
  if (exists(fs, root, "uv.lock")) {
    return {
      summary: `Python${pinned ? " from .python-version" : " 3.x"} with uv: uv sync`,
      steps: [...setup, `      - uses: ${SETUP_UV}`, "      - run: uv sync"].join("\n"),
    };
  }
  const pyproject = readText(fs, root, "pyproject.toml");
  // m4: a pyproject.toml with only `[tool.*]` tables is no project pip can install, so the
  // requirements file carries the dependencies.
  const installable =
    exists(fs, root, "setup.py") ||
    (pyproject !== null && (requirements === undefined || buildsProject(pyproject)));
  const command = installable
    ? 'python -m pip install -e ".[test]" pytest'
    : `python -m pip install -r ${requirements ?? "requirements.txt"} pytest`;
  return {
    summary: `Python${pinned ? " from .python-version" : " 3.x"} with pip: ${command}`,
    steps: [...setup, `      - run: ${command}`].join("\n"),
  };
}

/** The install steps for the repository at `root`: Node, Python, or both (Node first). */
export function planCiSetup(fs: FsPort, root: string): CiSetup {
  const pkg = readText(fs, root, "package.json");
  const node = pkg === null ? null : nodeSteps(fs, root, detectManager(fs, root, pkg));
  const python = pythonSteps(fs, root);
  if (node !== null && python !== null) {
    return {
      summary: `${node.summary}; ${python.summary}`,
      steps: `${node.steps}\n${python.steps}`,
    };
  }
  return (
    node ??
    python ?? {
      summary: "Node 24 with npm: npm ci (no package.json or Python project found; edit if needed)",
      steps: TEMPLATE_SETUP,
    }
  );
}
