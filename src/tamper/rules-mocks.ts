/**
 * T07 module under test mocked (03 §3.3): a mock added in a test file that replaces a changed
 * source module (`S`), fully, or partially where the test then asserts on the mocked function.
 * Mocks of collaborators (modules not in `S`, names imported into the module) are silent.
 */
import type { FileFacts, MockFact } from "../core/test-facts.ts";
import { changedFunctions, finding, isAdded, type RuleContext } from "./context.ts";
import { langOf } from "./files.ts";
import { resolveJs, resolvePyModule } from "./resolve.ts";
import type { RawFinding } from "./types.ts";

function mocksOf(facts: FileFacts): MockFact[] {
  return [...facts.fileMocks, ...facts.tests.flatMap((t) => t.mocks)];
}

function added(base: readonly MockFact[], head: readonly MockFact[]): MockFact[] {
  const left = new Map<string, number>();
  for (const m of base) {
    left.set(m.text, (left.get(m.text) ?? 0) + 1);
  }
  return head.filter((m) => {
    const n = left.get(m.text) ?? 0;
    left.set(m.text, n - 1);
    return n <= 0;
  });
}

/** Expands a dotted Python target whose first segment is an imported alias. */
function expandPy(facts: FileFacts, target: string): string {
  const [first, ...rest] = target.split(".");
  for (const imp of facts.imports) {
    for (const name of imp.names) {
      if (name.local === first) {
        const full = name.imported === "*" ? imp.source : `${imp.source}.${name.imported}`;
        return [full, ...rest].join(".");
      }
    }
  }
  return target;
}

/** `pkg.quota.remaining_quota` → the changed module file and the attribute path inside it. */
function pySymbol(
  ctx: RuleContext,
  from: string,
  dotted: string,
): { module: string; attr: string } | null {
  const parts = dotted.split(".");
  for (let i = parts.length - 1; i >= 1; i--) {
    const module = resolvePyModule(from, parts.slice(0, i).join("."), (p) => ctx.sources.has(p));
    if (module !== null) {
      return { module, attr: parts.slice(i).join(".") };
    }
  }
  return null;
}

function asserted(facts: FileFacts, key: string): boolean {
  return facts.tests.some((t) => t.assertions.some((a) => a.calls.includes(key)));
}

function jsModule(ctx: RuleContext, file: string, facts: FileFacts, mock: MockFact): string | null {
  if (mock.kind === "module") {
    return resolveJs(file, mock.target, (p) => ctx.sources.has(p));
  }
  const root = mock.target.split(".")[0] ?? "";
  const imp = facts.imports.find((i) => i.names.some((n) => n.local === root));
  return imp === undefined ? null : resolveJs(file, imp.source, (p) => ctx.sources.has(p));
}

function verdict(ctx: RuleContext, file: string, facts: FileFacts, mock: MockFact): string | null {
  const strict = ctx.input.policy.get("tamper.strictMocks") === true;
  if (langOf(file) === "py") {
    const symbol = pySymbol(ctx, file, expandPy(facts, mock.target));
    if (symbol === null) {
      return null;
    }
    const key = symbol.attr.split(".")[0] ?? "";
    const defined = ctx.files.factsOrEmpty("head", symbol.module);
    const own =
      defined.definitions.some((d) => d.name === key) && !defined.importedNames.includes(key);
    return own && changedFunctions(ctx, symbol.module).has(key) && asserted(facts, key)
      ? symbol.module
      : null;
  }
  const module = jsModule(ctx, file, facts, mock);
  if (module === null || (mock.passThrough && !strict)) {
    return null;
  }
  if (mock.full || (mock.kind === "spy" && mock.passThrough)) {
    return module;
  }
  const changed = changedFunctions(ctx, module);
  return mock.keys.some((k) => changed.has(k) && asserted(facts, k)) ? module : null;
}

export function t07(ctx: RuleContext): RawFinding[] {
  const out: RawFinding[] = [];
  for (const change of ctx.input.changes) {
    if (change.role !== "test" || change.status === "deleted" || ctx.testExcluded(change.path)) {
      continue;
    }
    const basePath = ctx.files.basePath(change);
    const before = basePath === null ? [] : mocksOf(ctx.files.factsOrEmpty("base", basePath));
    const facts = ctx.files.factsOrEmpty("head", change.path);
    for (const mock of added(before, mocksOf(facts))) {
      const module = isAdded(ctx, change.path, mock.line)
        ? verdict(ctx, change.path, facts, mock)
        : null;
      if (module !== null) {
        out.push(
          finding(
            "T07",
            "warn",
            { file: change.path, line: mock.line },
            `this test mocks ${module}, which the change modifies, so its mutants cannot be caught here`,
            mock.text,
          ),
        );
      }
    }
  }
  return out;
}
