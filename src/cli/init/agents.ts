/**
 * `init --agent <list>` names (R17, R15, W-36, OQ-08, OQ-09, TC-INI-026). v0.1.0 ships Claude
 * Code, the Agent Skill and the AGENTS.md block; `codex` sets up the Skill and the AGENTS.md
 * block for Codex (its hook is planned for v0.1.x, OD-3); `all` means exactly those four names. Every
 * other harness exits 2 before anything is written, with its planned release or, for Cursor,
 * the roadmap link and no date.
 */
import { WouldfailError } from "../../core/errors.ts";

export const SHIPPED_AGENTS = Object.freeze(["claude", "codex", "skill", "agents-md"] as const);
export type Agent = (typeof SHIPPED_AGENTS)[number];

export const ROADMAP_URL = "https://github.com/thatditsyboy/wouldfail#whats-next";

/** Harnesses `init` knows of but does not set up in this release. */
export const UNSHIPPED_AGENTS: Readonly<Record<string, string>> = Object.freeze({
  copilot: "planned for v0.1.x",
  gemini: "planned for v0.1.x",
  "grok-build": "planned for v0.1.x",
  opencode: "planned for v0.1.x",
  pi: "planned for v0.2",
  cursor: `not supported yet; see the roadmap: ${ROADMAP_URL}`,
});

const VALID_NAMES = `${SHIPPED_AGENTS.join(", ")} or all`;

function isShipped(name: string): name is Agent {
  return (SHIPPED_AGENTS as readonly string[]).includes(name);
}

function refuse(name: string): never {
  const unshipped = Object.hasOwn(UNSHIPPED_AGENTS, name) ? UNSHIPPED_AGENTS[name] : undefined;
  if (unshipped !== undefined) {
    throw new WouldfailError(
      "WF-E201",
      `--agent ${name}: ${unshipped}; nothing was written`,
      `this release sets up ${VALID_NAMES}`,
    );
  }
  throw new WouldfailError(
    "WF-E201",
    `--agent: unknown agent ${JSON.stringify(name)}; nothing was written`,
    `pass one or more of ${VALID_NAMES}, comma-separated (\`--agent claude,skill\`)`,
  );
}

/**
 * The selected agents in canonical order. Every name is checked before any is accepted, so one
 * bad name means nothing is written.
 */
export function resolveAgents(values: readonly string[]): readonly Agent[] {
  const names = values
    .flatMap((value) => value.split(","))
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) {
    throw new WouldfailError(
      "WF-E201",
      "--agent needs at least one name",
      `pass one or more of ${VALID_NAMES}, comma-separated`,
    );
  }
  const selected = new Set<Agent>();
  for (const name of names) {
    if (name === "all") {
      for (const agent of SHIPPED_AGENTS) {
        selected.add(agent);
      }
    } else if (isShipped(name)) {
      selected.add(name);
    } else {
      refuse(name);
    }
  }
  return SHIPPED_AGENTS.filter((agent) => selected.has(agent));
}
