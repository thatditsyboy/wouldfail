// TC-DOCS-009 / TC-DOCS-010 (NFR-27): the public surface is snapshotted; removing or changing an
// item needs a CHANGELOG.md entry naming it under Breaking, Deprecated or Behaviour change;
// additions need the snapshot updated with UPDATE_SURFACE=1 and a reviewed diff.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { currentSurface, diffSurface, missingChangelog, type Surface } from "../harness/surface.ts";

const SNAPSHOT = "test/contract/public-surface.json";
const changelog = existsSync("CHANGELOG.md") ? readFileSync("CHANGELOG.md", "utf8") : "";

describe("public surface", () => {
  it("matches the snapshot, or every removal and change is in the changelog", () => {
    const current = currentSurface();
    if (process.env["UPDATE_SURFACE"] === "1") {
      writeFileSync(SNAPSHOT, `${JSON.stringify(current, null, 2)}\n`);
    }
    const snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Surface;
    const diff = diffSurface(snapshot, current);
    expect(
      missingChangelog(diff, changelog),
      "add a Breaking/Deprecated/Behaviour change entry",
    ).toEqual([]);
    expect(diff.added, "new public items: run UPDATE_SURFACE=1 and review the diff").toEqual([]);
  });

  it("covers flags, exit codes, codes, config keys, report fields and the marker", () => {
    const keys = Object.keys(currentSurface());
    for (const key of [
      "flag --format",
      "exit 3",
      "code WF-E306",
      "config thresholds.fileFloor",
      "report summary.error.details[].failingTests",
      "report mutants[].operator",
      "marker sticky",
    ]) {
      expect(keys).toContain(key);
    }
  });

  it("TC-DOCS-010: renaming a JSON field fails until a Breaking entry names it", () => {
    const before = currentSurface();
    const renamed: Record<string, string> = { ...before };
    delete renamed["report summary.caught"];
    renamed["report summary.detected"] = "integer";
    const diff = diffSurface(before, renamed);
    expect(missingChangelog(diff, "")).toEqual(["report summary.caught"]);
    expect(
      missingChangelog(diff, "## 0.2.0\n\n### Minor Changes\n\n- `summary.caught` renamed\n"),
    ).toEqual(["report summary.caught"]);
    expect(
      missingChangelog(
        diff,
        "## 0.2.0\n\n### Breaking\n\n- `summary.caught` is now `summary.detected`\n",
      ),
    ).toEqual([]);
    expect(diff.added).toEqual(["report summary.detected"]);
  });
});
