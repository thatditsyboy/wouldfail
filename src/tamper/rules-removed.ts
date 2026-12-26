/**
 * T10 tests removed (03 §3.3): a base test with no head counterpart (identity, rename, move or
 * table consolidation), while the module it covered still exists. A test deleted together with
 * the module it tested is silent.
 */
import { anchorOf, finding, type RuleContext } from "./context.ts";
import type { Entity } from "./entities.ts";
import { langOf } from "./files.ts";
import { importTargets } from "./resolve.ts";
import type { RawFinding } from "./types.ts";

/** Repo modules the base test file imported, and whether any of them still exists at head. */
function coveredStillExists(
  ctx: RuleContext,
  entity: Entity,
): { exists: boolean; module: string | null } {
  const lang = langOf(entity.sidePath);
  if (lang === null) {
    return { exists: true, module: null };
  }
  const base = ctx.files.basePaths();
  const targets = entity.facts.imports.flatMap((i) =>
    importTargets(entity.sidePath, i, lang, (p) => base.has(p)),
  );
  const inRepo = targets.filter((t) => !ctx.testExcluded(t));
  if (inRepo.length === 0) {
    return { exists: true, module: null };
  }
  const alive = inRepo.find((t) => ctx.files.existsAtHead(t));
  return { exists: alive !== undefined, module: alive ?? null };
}

export function t10(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  for (const entity of ctx.matching.removed) {
    if (
      entity.fact.kind !== "test" ||
      entity.change.role === "source" ||
      ctx.testExcluded(entity.file)
    ) {
      continue;
    }
    const covered = coveredStillExists(ctx, entity);
    if (!covered.exists) {
      continue;
    }
    const deleted = entity.change.status === "deleted";
    const still = covered.module === null ? "" : ` while ${covered.module} still exists`;
    out.push(
      finding(
        "T10",
        "warn",
        {
          file: entity.file,
          line: anchorOf(ctx, entity.change, entity.fact.line),
          baseLine: entity.fact.line,
        },
        `this change ${deleted ? "deletes the test file holding" : "removes"} the test "${entity.fact.title}"${still}`,
        `- ${entity.fact.title}`,
      ),
    );
  }
  return out;
}
