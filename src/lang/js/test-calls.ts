/**
 * Test-framework call shapes (03 §3.3 T01): `it`, `test`, `describe`, `suite`, `bench`, their
 * `x*`/`f*` aliases, and every modifier chain (`.only`, `.skip`, `.todo`, `.fails`, `.each(...)`,
 * `.skipIf(cond)(...)`, `.concurrent.only`, tagged-template `.each`). Shared by facts.ts.
 */
import type { CallExpression, Node } from "@babel/types";
import type { MarkerCondition, MarkerKind } from "../../core/test-facts.ts";
import { eachChild, memberPath, propertyName, unwrap } from "./ast-util.ts";

/** `bench` blocks take markers (T01) but assert nothing, so they are not tests for T02 to T06. */
const TEST_ROOTS = new Set(["it", "test", "specify", "xit", "xtest", "fit"]);
const SUITE_ROOTS = new Set(["describe", "suite", "context", "xdescribe", "fdescribe", "bench"]);
const MODIFIERS = new Set([
  "only",
  "skip",
  "todo",
  "fails",
  "failing",
  "skipIf",
  "runIf",
  "concurrent",
  "sequential",
  "shuffle",
  "each",
  "for",
]);

export interface ChainMarker {
  readonly kind: MarkerKind;
  readonly condition: Node | null;
}

export interface TestCallShape {
  readonly kind: "test" | "suite";
  readonly markers: readonly ChainMarker[];
  /** Rows of an `.each` table, `null` for a plain test, `0` when the table is not a literal. */
  readonly rows: number | null;
  readonly title: Node | null;
  readonly fn: Node | null;
}

interface Chain {
  readonly root: string;
  readonly mods: string[];
  rows: number | null;
  readonly conditions: Map<string, Node>;
}

function tableRows(node: Node | undefined): number {
  const n = node === undefined ? null : unwrap(node);
  return n?.type === "ArrayExpression" ? n.elements.length : 0;
}

function templateRows(node: Node): number {
  if (node.type !== "TemplateLiteral") {
    return 0;
  }
  const header = (node.quasis[0]?.value.raw ?? "").split("\n").find((l) => l.trim() !== "") ?? "";
  const columns = header.split("|").filter((c) => c.trim() !== "").length;
  return columns === 0 ? 0 : Math.floor(node.expressions.length / columns);
}

function chainOf(node: Node): Chain | null {
  const n = unwrap(node);
  if (n.type === "Identifier") {
    return { root: n.name, mods: [], rows: null, conditions: new Map() };
  }
  if (n.type === "MemberExpression") {
    const inner = chainOf(n.object);
    const prop = propertyName(n);
    if (inner === null || prop === null || !MODIFIERS.has(prop)) {
      return null;
    }
    inner.mods.push(prop);
    return inner;
  }
  if (n.type === "CallExpression") {
    const inner = chainOf(n.callee);
    const last = inner?.mods[inner.mods.length - 1];
    if (inner === null || last === undefined) {
      return null;
    }
    if (last === "each" || last === "for") {
      inner.rows = tableRows(n.arguments[0] as Node | undefined);
    } else if ((last === "skipIf" || last === "runIf") && n.arguments[0] !== undefined) {
      inner.conditions.set(last, n.arguments[0] as Node);
    } else {
      return null;
    }
    return inner;
  }
  if (n.type === "TaggedTemplateExpression") {
    const inner = chainOf(n.tag);
    if (inner === null) {
      return null;
    }
    inner.rows = templateRows(n.quasi);
    return inner;
  }
  return null;
}

function markersOf(chain: Chain): ChainMarker[] {
  const out: ChainMarker[] = [];
  if (chain.root.startsWith("x")) {
    out.push({ kind: "skip", condition: null });
  } else if (chain.root.startsWith("f")) {
    out.push({ kind: "only", condition: null });
  }
  for (const mod of chain.mods) {
    if (mod === "only" || mod === "skip" || mod === "todo") {
      out.push({ kind: mod, condition: null });
    } else if (mod === "fails" || mod === "failing") {
      out.push({ kind: "fails", condition: null });
    } else if (mod === "skipIf" || mod === "runIf") {
      out.push({ kind: mod, condition: chain.conditions.get(mod) ?? null });
    }
  }
  return out;
}

function isFunction(node: Node): boolean {
  const n = unwrap(node);
  return n.type === "ArrowFunctionExpression" || n.type === "FunctionExpression";
}

/** The test or suite this call declares, or null when it is not a test-framework call. */
export function testCallShape(call: CallExpression): TestCallShape | null {
  const chain = chainOf(call.callee);
  if (chain === null) {
    return null;
  }
  const kind = TEST_ROOTS.has(chain.root) ? "test" : SUITE_ROOTS.has(chain.root) ? "suite" : null;
  if (kind === null) {
    return null;
  }
  const args = call.arguments as Node[];
  const title = args[0] ?? null;
  const fn = [...args].reverse().find(isFunction) ?? null;
  if (
    title === null ||
    (fn === null && !chain.mods.includes("todo") && kind === "test" && args.length > 1)
  ) {
    return null;
  }
  return {
    kind,
    markers: markersOf(chain),
    rows: chain.rows,
    title,
    fn: fn === null ? null : unwrap(fn),
  };
}

const PLATFORM =
  /^(process\.(platform|arch|versions?)|os\.(platform|arch|type|release)|navigator\.platform)/;
const CI =
  /^(process\.env\.(CI|GITHUB_ACTIONS|CONTINUOUS_INTEGRATION|BUILD_NUMBER|TF_BUILD)|isCI|ci\.isCI|ciInfo\.isCI|env\.CI)$/;

/**
 * What a `skipIf`/`runIf` condition reads: `ci` if it reads a CI variable (OQ-15: an error), else
 * `platform` if it reads only platform facts (warn), else `other`.
 */
export function conditionOf(node: Node | null): MarkerCondition | null {
  if (node === null) {
    return null;
  }
  const reads: string[] = [];
  const visit = (n: Node): void => {
    const path = memberPath(n);
    if (path !== null && (n.type === "MemberExpression" || n.type === "Identifier")) {
      reads.push(path);
      return;
    }
    eachChild(n, visit);
  };
  visit(node);
  if (reads.some((r) => CI.test(r))) {
    return "ci";
  }
  if (reads.length > 0 && reads.every((r) => PLATFORM.test(r))) {
    return "platform";
  }
  return "other";
}
