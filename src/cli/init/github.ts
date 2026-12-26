/**
 * `init --github` and `init --badge` (FR-91, FR-110, M-20, R-PM3, REL-12, TC-INI-001, TC-INI-005,
 * N-PM-8). Templates A and C come from templates/ (embedded at build time). The action line is
 * pinned to the release this build carries; a development build pins none and says so. The badge
 * README snippet and the CODEOWNERS line are printed, never written.
 */
import { WouldfailError } from "../../core/errors.ts";
import { type CiSetup, TEMPLATE_SETUP } from "./ci-setup.ts";
import { EMBEDDED_FILES } from "./embedded.ts";
import type { RepoFacts } from "./repo.ts";

export const WORKFLOW_PATH = ".github/workflows/wouldfail.yml";
export const BADGE_WORKFLOW_PATH = ".github/workflows/wouldfail-badge.yml";

export interface ActionPin {
  readonly sha: string;
  readonly version: string;
}

const ACTION_PLACEHOLDER = "thatditsyboy/wouldfail-action@<SHA> # v<VERSION>";
const BRANCH_PLACEHOLDER = "<DEFAULT_BRANCH>";
const DEV_SHA = "0".repeat(40);
export const BADGE_DOCS_URL =
  "https://github.com/thatditsyboy/wouldfail/blob/main/docs/reading-the-report.md#badge";

/** The action release this build pins (scripts/build.mjs `actionPin`), or null in development. */
export function buildPin(): ActionPin | null {
  return typeof __WOULDFAIL_ACTION_PIN__ === "undefined" ? null : __WOULDFAIL_ACTION_PIN__;
}

declare const __WOULDFAIL_ACTION_PIN__: ActionPin | null;

function fill(template: string, placeholder: string, value: string): string {
  if (!template.includes(placeholder)) {
    throw new WouldfailError("WF-E401", `internal error: template lacks ${placeholder}`);
  }
  return template.replaceAll(placeholder, value);
}

function pinAction(template: string, pin: ActionPin | null, version: string): string {
  const line =
    pin === null
      ? `thatditsyboy/wouldfail-action@${DEV_SHA} # v${version}`
      : `thatditsyboy/wouldfail-action@${pin.sha} # v${pin.version}`;
  return fill(template, ACTION_PLACEHOLDER, line);
}

/** The template's npm install steps swapped for the repository's own (DX-2). */
function withSetup(template: string, setup: CiSetup | null): string {
  return setup === null ? template : fill(template, TEMPLATE_SETUP, setup.steps);
}

/** Template A with the action pinned and the repository's install steps. */
export function renderWorkflow(
  pin: ActionPin | null,
  version: string,
  setup: CiSetup | null = null,
): string {
  return withSetup(pinAction(EMBEDDED_FILES["templates/wouldfail.yml"], pin, version), setup);
}

/** Template C with the action pinned and `on.push.branches` set to the default branch (M-20). */
export function renderBadgeWorkflow(
  pin: ActionPin | null,
  version: string,
  branch: string,
  setup: CiSetup | null = null,
): string {
  return withSetup(
    fill(
      pinAction(EMBEDDED_FILES["templates/wouldfail-badge.yml"], pin, version),
      BRANCH_PLACEHOLDER,
      branch,
    ),
    setup,
  );
}

export function devPinWarning(version: string): string {
  return (
    `this development build pins no released wouldfail-action: the workflow uses ` +
    `wouldfail-action@${DEV_SHA} # v${version}; replace that line with a released commit SHA ` +
    "before you commit the workflow"
  );
}

/** What `--github` prints after the file list (R-PM3, N-PM-8). */
export function githubNotes(facts: RepoFacts): string[] {
  const owner = facts.slug === null ? "@<owner-or-team>" : `@${facts.slug.owner}`;
  return [
    'The required check is "wouldfail / analyze". It observes by default; set "mode": "gate" in',
    "wouldfail.config.json on the default branch to make it blocking.",
    "",
    "The gate is authoritative only when changes to .github/workflows/** require code-owner",
    "review: a pull request controls its own workflow file. Add this line to .github/CODEOWNERS",
    '(use a person or an @org/team) and turn on "Require review from Code Owners" for the default',
    "branch:",
    "",
    `  .github/workflows/** ${owner}`,
  ];
}

/** The README badge (printed only; README is never written). */
export function badgeSnippet(facts: RepoFacts): string[] {
  const owner = facts.slug?.owner ?? "<owner>";
  const repo = facts.slug?.repo ?? "<repo>";
  const url = `https://raw.githubusercontent.com/${owner}/${repo}/wouldfail-data/badge.json`;
  const lines = [
    "Add the badge to your README (wouldfail does not edit it):",
    "",
    `  [![test strength](https://img.shields.io/endpoint?url=${url})](${BADGE_DOCS_URL})`,
  ];
  if (facts.slug === null) {
    const why = facts.remote === "none" ? "no `origin` remote" : "`origin` is not a GitHub remote";
    lines.push("", `Replace <owner> and <repo> with the GitHub repository (${why} was found).`);
  }
  return lines;
}
