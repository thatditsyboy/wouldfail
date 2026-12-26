import type { SourceMoveNotice } from "./types.ts";

/** WF-W208 text (R-WD8): both paths, and why the next change there would not be measured. */
export function moveNotice(move: SourceMoveNotice): string {
  if (move.package !== undefined) {
    return `${move.from} imports the committed dependency ${move.package} (${move.to}), which this change updates; dependency files are not measured (R-WD8)`;
  }
  if (move.code === "WF-W211") {
    return `${move.from} lost measured source lines and ${move.to}, which is not measured (${move.reason ?? "excluded"}), gained code in the same change; nothing links them, so check the code did not move there (R-WD8)`;
  }
  if (move.excluded === true) {
    return `${move.from} imports ${move.to}, which this change touches and the base config excludes, so it is not measured (R-WD8)`;
  }
  return `${move.from} was source at the base ref and is now ${move.to}; this run measured it as source, but later changes there are not (R-WD8)`;
}
