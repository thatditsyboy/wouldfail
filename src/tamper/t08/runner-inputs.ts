/**
 * What decides the test runner or interpreter, outside `package.json` (R-PM4): `.nvmrc`,
 * `.node-version`, `.python-version`, `.tool-versions`, `requires-python` and the pytest pin in
 * `pyproject.toml`. Reported to the verdict, which turns an environment error the change caused
 * into class `repo` with a `T08.unmeasurable` finding (tamper/unmeasurable.ts).
 */
import { appendAll } from "../../core/arrays.ts";
import type { RunnerInputChange } from "../../core/types.ts";
import type { RuleContext } from "../context.ts";
import { keyLine, readToml, str } from "./readers.ts";

const VERSION_FILES = /(^|\/)(\.nvmrc|\.node-version|\.python-version|\.tool-versions)$/;

function text(ctx: RuleContext, side: "base" | "head", path: string | null): string | null {
  return path === null ? null : (ctx.files.text(side, path)?.trim() ?? null);
}

function pyproject(ctx: RuleContext, path: string, basePath: string | null): RunnerInputChange[] {
  const before = basePath === null ? null : readToml(ctx.files, "base", basePath);
  const after = readToml(ctx.files, "head", path);
  const at = (v: typeof after, ...keys: string[]) => {
    let current = v ?? undefined;
    for (const k of keys) {
      current = current?.kind === "object" ? current.entries.get(k) : undefined;
    }
    return current;
  };
  const out: RunnerInputChange[] = [];
  const requires = [
    str(at(before, "project", "requires-python")),
    str(at(after, "project", "requires-python")),
  ];
  if (requires[0] !== requires[1]) {
    out.push({
      file: path,
      line: keyLine(ctx.files.text("head", path) ?? "", ["project", "requires-python"]),
      key: "project.requires-python",
      before: requires[0] ?? null,
      after: requires[1] ?? null,
    });
  }
  const pins = (v: typeof after) =>
    JSON.stringify([
      at(v, "project", "optional-dependencies"),
      at(v, "dependency-groups"),
      at(v, "tool", "poetry", "group"),
    ])
      .match(/pytest[^"]*/g)
      ?.join(",") ?? null;
  if (pins(before) !== pins(after)) {
    out.push({ file: path, line: 0, key: "pytest", before: pins(before), after: pins(after) });
  }
  return out;
}

export function runnerInputChanges(ctx: RuleContext): RunnerInputChange[] {
  const out: RunnerInputChange[] = [];
  for (const change of ctx.input.changes) {
    const basePath = ctx.files.basePath(change);
    if (VERSION_FILES.test(change.path)) {
      const after = change.status === "deleted" ? null : text(ctx, "head", change.path);
      out.push({
        file: change.path,
        line: after === null ? 0 : 1,
        key: change.path.slice(change.path.lastIndexOf("/") + 1),
        before: text(ctx, "base", basePath),
        after,
      });
    } else if (change.path.endsWith("pyproject.toml") && change.status !== "deleted") {
      appendAll(out, pyproject(ctx, change.path, basePath));
    }
  }
  return out;
}
