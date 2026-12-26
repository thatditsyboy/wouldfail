/**
 * JS/TS instrumentation for execution (02 §2.6, §2.7; spikes S3, S4, SP1, SP4; R-PM2):
 *
 * - **Probe sites.** For a mutated span, the site is the nearest ancestor statement whose parent
 *   is a statement list (`Program`, `BlockStatement`, `SwitchCase`, `StaticBlock`, a TS module
 *   block). Any test that executes the span executed that statement, so selection from site hits
 *   is a superset.
 * - **Probe header.** Installed once per file, after the directive prologue, on the same line. It
 *   reaches `fs` only through `globalThis.process.getBuiltinModule` (no bare `process`, SP4),
 *   attributes a hit to the current test (vitest worker state when `current.type === "test"`,
 *   with the suite chain as the name; else jest's `expect.getState()`), dedupes, and appends one
 *   NDJSON line per new (site, file, test) to the file named by a random env var.
 * - **Load marker.** For mutant runs: writes `1` to the file named by a random env var as soon as
 *   the mutated module begins executing (A6).
 * - **Statement canary.** `void 0;` at a site. The text canary is `text-canary.ts` (R-PM2).
 *
 * Nothing inserted contains a newline, so every line number stays the same; the TS variant types
 * its parameters `any` so the file still compiles under `strict` and `types: ["jest"]`.
 */
import type { Node } from "@babel/types";
import { isTypeScript, parseJs } from "./parse.ts";

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

interface Decoded {
  readonly bom: Buffer;
  readonly text: string;
}

function decode(bytes: Buffer): Decoded {
  const bom = bytes.subarray(0, 3).equals(BOM) ? BOM : Buffer.alloc(0);
  return { bom, text: bytes.subarray(bom.length).toString("utf8") };
}

function encode(decoded: Decoded, text: string): Buffer {
  return Buffer.concat([decoded.bom, Buffer.from(text, "utf8")]);
}

/** Text offset (UTF-16 units after the BOM) of a byte offset into the stored file. */
export function textOffsetOf(bytes: Buffer, byteOffset: number): number {
  const decoded = decode(bytes);
  return bytes
    .subarray(decoded.bom.length, Math.max(decoded.bom.length, byteOffset))
    .toString("utf8").length;
}

const STATEMENT_LISTS = new Set([
  "Program",
  "BlockStatement",
  "SwitchCase",
  "StaticBlock",
  "TSModuleBlock",
]);

type Walkable = Node & Record<string, unknown>;

function children(node: Walkable): Walkable[] {
  const out: Walkable[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "extra" || key === "comments" || key.endsWith("Comments")) {
      continue;
    }
    const push = (v: unknown) => {
      if (
        v !== null &&
        typeof v === "object" &&
        typeof (v as { type?: unknown }).type === "string"
      ) {
        out.push(v as Walkable);
      }
    };
    if (Array.isArray(value)) {
      value.forEach(push);
    } else {
      push(value);
    }
  }
  return out;
}

export interface Instrumentable {
  /** Probe-site offset (statement start) for each requested text offset, or null. */
  readonly sites: ReadonlyArray<number | null>;
  /** Where the header and the load marker go. */
  readonly headerAt: number;
}

/**
 * Finds the probe site for each text offset, and the header position. `null` from the whole
 * function means the file does not parse (it is then never instrumented).
 */
export function analyzeForProbes(
  path: string,
  bytes: Buffer,
  offsets: readonly number[],
): Instrumentable | null {
  const { text } = decode(bytes);
  const parsed = parseJs(path, text);
  if (parsed.kind !== "ok") {
    return null;
  }
  const program = parsed.ast.program;
  const directives = program.directives;
  const lastDirective = directives[directives.length - 1];
  const first = program.body[0];
  const headerAt =
    lastDirective !== undefined
      ? (lastDirective.end ?? 0)
      : first !== undefined
        ? (first.start ?? 0)
        : text.length;
  const sites = offsets.map((offset) => siteFor(program as unknown as Walkable, offset));
  return { sites, headerAt };
}

function siteFor(program: Walkable, offset: number): number | null {
  let best: number | null = null;
  const visit = (node: Walkable, parentIsList: boolean) => {
    const start = node.start ?? -1;
    const end = node.end ?? -1;
    if (start > offset || end <= offset) {
      return;
    }
    if (parentIsList && node.type !== "Program") {
      best = start;
    }
    const list = STATEMENT_LISTS.has(node.type);
    for (const child of children(node)) {
      visit(child, list && isStatementOf(node, child));
    }
  };
  visit(program, false);
  return best;
}

/** True when `child` sits in `node`'s statement list (not its test, label, ...). */
function isStatementOf(node: Walkable, child: Walkable): boolean {
  const lists: unknown[] =
    node.type === "SwitchCase"
      ? (node["consequent"] as unknown[])
      : ((node["body"] as unknown[] | undefined) ?? []);
  return Array.isArray(lists) && lists.includes(child);
}

export interface ProbeNames {
  /** Random global the header installs and the sites call. */
  readonly global: string;
  /** Random env var naming the hits file. */
  readonly hitsEnv: string;
}

/** The per-file probe header (no newline). */
export function probeHeader(path: string, names: ProbeNames): string {
  const ts = isTypeScript(path);
  const any = ts ? ":any" : "";
  const g = JSON.stringify(names.global);
  const e = JSON.stringify(names.hitsEnv);
  return (
    `;(function(g${any}){if(g[${g}])return;` +
    `var f${any}=g.process.getBuiltinModule("node:fs"),p${any}=g.process.env[${e}],s${any}=new Set();` +
    `g[${g}]=function(k${any}){try{var t${any}=null,n${any}=null,w${any}=g.__vitest_worker__;` +
    `if(w){var c${any}=w.current;t=w.filepath||(c&&c.file&&c.file.filepath)||null;` +
    `if(c&&c.type==="test"){var a${ts ? ":any[]" : ""}=[];` +
    `for(var x${any}=c;x&&x.name!==undefined&&!x.filepath;x=x.suite)a.unshift(x.name);n=a.join(" > ");}}` +
    `else{var e${any}=g.expect,st${any}=e&&typeof e.getState==="function"?e.getState():null;` +
    `if(st&&st.testPath){t=st.testPath;n=st.currentTestName||null;}}` +
    `var key${any}=k+"\\u0000"+t+"\\u0000"+n;if(s.has(key))return;s.add(key);` +
    `if(p)f.appendFileSync(p,JSON.stringify({k:k,f:t,t:n})+"\\n");}catch(_){}};})(globalThis);`
  );
}

/** One site call (no newline). */
export function probeCall(names: ProbeNames, id: number, path: string): string {
  const target = isTypeScript(path) ? "(globalThis as any)" : "globalThis";
  return `;${target}[${JSON.stringify(names.global)}](${id});`;
}

/** The load marker (no newline). */
export function loadMarker(path: string, markerEnv: string): string {
  const any = isTypeScript(path) ? ":any" : "";
  return (
    `;(function(g${any}){try{g.process.getBuiltinModule("node:fs")` +
    `.writeFileSync(g.process.env[${JSON.stringify(markerEnv)}],"1")}catch(_){}})(globalThis);`
  );
}

interface Insertion {
  readonly at: number;
  readonly text: string;
}

function applyInsertions(decoded: Decoded, insertions: readonly Insertion[]): Buffer {
  // Later offsets first, and at equal offsets the earlier-listed insertion ends up first.
  const sorted = [...insertions]
    .map((ins, order) => ({ ...ins, order }))
    .sort((a, b) => b.at - a.at || b.order - a.order);
  let text = decoded.text;
  for (const ins of sorted) {
    const atEnd = ins.at >= text.length;
    // A trailing line comment would swallow code appended on its line.
    const prefix = atEnd && text.length > 0 && !text.endsWith("\n") ? "\n" : "";
    text = text.slice(0, ins.at) + prefix + ins.text + text.slice(ins.at);
  }
  return encode(decoded, text);
}

export interface ProbePlan {
  readonly path: string;
  readonly headerAt: number;
  /** Site offset → probe id. */
  readonly sites: ReadonlyMap<number, number>;
}

/** The instrumented file for the fused baseline run. */
export function instrumentFile(bytes: Buffer, plan: ProbePlan, names: ProbeNames): Buffer {
  const decoded = decode(bytes);
  const insertions: Insertion[] = [{ at: plan.headerAt, text: probeHeader(plan.path, names) }];
  for (const [at, id] of plan.sites) {
    insertions.push({ at, text: probeCall(names, id, plan.path) });
  }
  return applyInsertions(decoded, insertions);
}

/**
 * The file a mutant (or canary) run executes: `bytes` already hold the edit; the load marker is
 * inserted at the header position, which lies before any mutated span.
 */
export function withLoadMarker(
  bytes: Buffer,
  path: string,
  headerAt: number,
  markerEnv: string,
): Buffer {
  return applyInsertions(decode(bytes), [{ at: headerAt, text: loadMarker(path, markerEnv) }]);
}

/** Statement canary: `void 0;` at a probe site (SEC-63a). */
export function statementCanary(bytes: Buffer, site: number): Buffer {
  return applyInsertions(decode(bytes), [{ at: site, text: "void 0;" }]);
}
