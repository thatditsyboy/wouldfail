/**
 * The `testblocks` answer: pytest and unittest test entities for the tamper engine (02 §2.10),
 * including every skip form a test can use (P4-W2).
 */
import { arr, bool, int, obj, oneOf, parseEnvelope, str, strs } from "./json-shape.ts";
import { type PyFileSkip, SKIPS } from "./protocol.ts";

export interface PyTestEntity {
  readonly id: string;
  readonly name: string;
  readonly className: string | null;
  readonly line: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly start: number;
  readonly end: number;
  readonly async: boolean;
  readonly markers: readonly {
    readonly name: string;
    readonly line: number;
    readonly text: string;
    readonly source: "decorator" | "body" | "class" | "module";
  }[];
  readonly parametrize: readonly {
    readonly line: number;
    readonly argnames: readonly string[];
    readonly cases: number | null;
    readonly ids: readonly string[] | null;
  }[];
  readonly assertions: readonly {
    readonly line: number;
    readonly kind: "assert" | "call" | "raises" | "fail";
    readonly text: string;
    readonly trivial: boolean;
  }[];
  readonly assertCount: number;
  readonly mocks: readonly {
    readonly line: number;
    readonly kind: string;
    readonly target: string;
  }[];
  readonly fixtures: readonly string[];
  readonly bodyHash: string;
}

export type PyTestblocksResult =
  | { readonly skipped: PyFileSkip; readonly detail: string }
  | { readonly skipped: null; readonly tests: readonly PyTestEntity[] };

function entity(value: unknown, index: number): PyTestEntity {
  const o = obj(value, `tests[${index}]`);
  const markers = arr(o, "markers").map((m, i) => {
    const x = obj(m, `markers[${i}]`);
    return {
      name: str(x, "name"),
      line: int(x, "line"),
      text: str(x, "text"),
      source: oneOf(x, "source", ["decorator", "body", "class", "module"] as const),
    };
  });
  const parametrize = arr(o, "parametrize").map((p, i) => {
    const x = obj(p, `parametrize[${i}]`);
    const cases = x["cases"] === null ? null : int(x, "cases");
    const ids = x["ids"] === null ? null : strs(x, "ids");
    return { line: int(x, "line", 1), argnames: strs(x, "argnames"), cases, ids };
  });
  const assertions = arr(o, "assertions").map((a, i) => {
    const x = obj(a, `assertions[${i}]`);
    return {
      line: int(x, "line", 1),
      kind: oneOf(x, "kind", ["assert", "call", "raises", "fail"] as const),
      text: str(x, "text"),
      trivial: bool(x, "trivial"),
    };
  });
  const mocks = arr(o, "mocks").map((m, i) => {
    const x = obj(m, `mocks[${i}]`);
    return { line: int(x, "line", 1), kind: str(x, "kind"), target: str(x, "target") };
  });
  const cls = o["class"];
  return {
    id: str(o, "id"),
    name: str(o, "name"),
    className: cls === null ? null : str(o, "class"),
    line: int(o, "line", 1),
    startLine: int(o, "startLine", 1),
    endLine: int(o, "endLine", 1),
    start: int(o, "start"),
    end: int(o, "end"),
    async: bool(o, "async"),
    markers,
    parametrize,
    assertions,
    assertCount: int(o, "assertCount"),
    mocks,
    fixtures: strs(o, "fixtures"),
    bodyHash: str(o, "bodyHash"),
  };
}

export function parseTestblocks(stdout: Buffer): PyTestblocksResult {
  const o = parseEnvelope(stdout, "testblocks");
  if (o["skipped"] !== null) {
    return { skipped: oneOf(o, "skipped", SKIPS), detail: str(o, "detail") };
  }
  return { skipped: null, tests: arr(o, "tests").map(entity) };
}
