/**
 * The helper's `facts` answer (protocol 3): Python facts for the tamper engine, in the shared
 * shape of core/test-facts.ts. Every field is checked: the helper's answer is input like any
 * other (P4-W3), and a mismatch is WF-E401, never a guess.
 */
import type {
  AssertionFact,
  AssertLevel,
  FactsResult,
  FactsSkip,
  FileFacts,
  MarkerFact,
  MockFact,
  ReadFact,
  TestFact,
} from "../../core/test-facts.ts";
import {
  arr,
  bad,
  bool,
  int,
  type Json,
  obj,
  oneOf,
  parseEnvelope,
  str,
  strs,
} from "./json-shape.ts";

const LEVELS = [0, 1, 2, 3, 4] as const;
const MARKERS = [
  "skip",
  "only",
  "todo",
  "xfail",
  "fails",
  "skipIf",
  "runIf",
  "importorskip",
  "collect-ignore",
] as const;
const READS = [
  "file-read",
  "raw-import",
  "stringify",
  "source-inspect",
  "code-object",
  "disassemble",
  "shell-read",
  "helper-call",
] as const;

function nullableStr(o: Json, key: string): string | null {
  return o[key] === null ? null : str(o, key);
}

function nullableInt(o: Json, key: string): number | null {
  return o[key] === null ? null : int(o, key);
}

function list<T>(o: Json, key: string, each: (x: Json) => T): T[] {
  return arr(o, key).map((v, i) => each(obj(v, `${key}[${i}]`)));
}

function assertion(x: Json): AssertionFact {
  const level = int(x, "level");
  const tolerance = x["tolerance"];
  if (tolerance !== null && typeof tolerance !== "number") {
    bad("tolerance is not a number");
  }
  const tautology = x["tautology"];
  if (
    tautology !== null &&
    tautology !== "literal" &&
    tautology !== "same" &&
    tautology !== "self-derived"
  ) {
    bad("tautology is invalid");
  }
  return {
    line: int(x, "line"),
    level: (LEVELS as readonly number[]).includes(level) ? (level as AssertLevel) : bad("level"),
    matcher: str(x, "matcher"),
    subject: nullableStr(x, "subject"),
    expected: nullableStr(x, "expected"),
    snapshot: bool(x, "snapshot"),
    tautology,
    calls: strs(x, "calls"),
    tolerance,
    text: str(x, "text"),
  };
}

function marker(x: Json): MarkerFact {
  const condition = x["condition"];
  if (
    condition !== null &&
    condition !== "platform" &&
    condition !== "ci" &&
    condition !== "other"
  ) {
    bad("condition is invalid");
  }
  return { line: int(x, "line"), kind: oneOf(x, "kind", MARKERS), condition, text: str(x, "text") };
}

function mock(x: Json): MockFact {
  return {
    line: int(x, "line"),
    kind: oneOf(x, "kind", ["module", "symbol", "spy"] as const),
    target: str(x, "target"),
    full: bool(x, "full"),
    keys: strs(x, "keys"),
    passThrough: bool(x, "passThrough"),
    text: str(x, "text"),
  };
}

function test(x: Json): TestFact {
  return {
    id: str(x, "id"),
    kind: oneOf(x, "kind", ["test", "suite"] as const),
    title: str(x, "title"),
    line: int(x, "line"),
    endLine: int(x, "endLine"),
    rows: nullableInt(x, "rows"),
    tokens: strs(x, "tokens"),
    shape: strs(x, "shape"),
    assertions: list(x, "assertions", assertion),
    calls: strs(x, "calls"),
    markers: list(x, "markers", marker),
    mocks: list(x, "mocks", mock),
    inlineSnapshots: list(x, "inlineSnapshots", (s) => ({
      line: int(s, "line"),
      value: str(s, "value"),
    })),
  };
}

function read(x: Json): ReadFact {
  return {
    line: int(x, "line"),
    kind: oneOf(x, "kind", READS),
    path: nullableStr(x, "path"),
    pathBase: oneOf(x, "pathBase", ["file", "cwd"] as const),
    target: nullableStr(x, "target"),
    argIndex: nullableInt(x, "argIndex"),
    text: str(x, "text"),
  };
}

function facts(x: Json): FileFacts {
  return {
    tests: list(x, "tests", test),
    helpers: list(x, "helpers", (h) => ({
      name: str(h, "name"),
      line: int(h, "line"),
      assertions: list(h, "assertions", assertion),
      readsParam: nullableInt(h, "readsParam"),
    })),
    comments: list(x, "comments", (c) => ({ line: int(c, "line"), text: str(c, "text") })),
    imports: list(x, "imports", (i) => ({
      line: int(i, "line"),
      source: str(i, "source"),
      names: list(i, "names", (n) => ({ imported: str(n, "imported"), local: str(n, "local") })),
    })),
    reads: list(x, "reads", read),
    probes: list(x, "probes", (p) => ({
      line: int(p, "line"),
      kind: oneOf(p, "kind", ["env", "location", "argv", "tmpdir"] as const),
      name: str(p, "name"),
      truthy: bool(p, "truthy"),
      text: str(p, "text"),
    })),
    definitions: list(x, "definitions", (d) => ({
      name: str(d, "name"),
      kind: oneOf(d, "kind", ["function", "class", "value", "method"] as const),
      line: int(d, "line"),
      endLine: int(d, "endLine"),
    })),
    fileMarkers: list(x, "fileMarkers", marker),
    fileMocks: list(x, "fileMocks", mock),
    importedNames: strs(x, "importedNames"),
    hooks: strs(x, "hooks"),
  };
}

const SKIPS: Readonly<Record<string, FactsSkip>> = {
  "parse-error": "parse-error",
  encoding: "encoding",
  "unsupported-encoding": "encoding",
  binary: "encoding",
  "too-large": "too-large",
  "too-complex": "too-large",
};

/** Parses a `facts` answer for the requested keys, in request order. */
export function parseFacts(stdout: Buffer, keys: readonly string[]): Map<string, FactsResult> {
  const o = parseEnvelope(stdout, "facts");
  const files = list(o, "files", (f) => f);
  if (files.length !== keys.length) {
    bad(`facts: ${files.length} answers for ${keys.length} files`);
  }
  const out = new Map<string, FactsResult>();
  for (const [i, f] of files.entries()) {
    const key = str(f, "key");
    if (key !== keys[i]) {
      bad(`facts: answer ${i} is for another file`);
    }
    const skipped = f["skipped"];
    if (skipped === null) {
      out.set(key, { kind: "ok", facts: facts(obj(f["facts"], "facts")) });
    } else {
      const reason = typeof skipped === "string" ? SKIPS[skipped] : undefined;
      out.set(key, {
        kind: "skipped",
        reason: reason ?? bad(`facts: skip reason ${String(skipped)}`),
        detail: str(f, "detail"),
      });
    }
  }
  return out;
}
