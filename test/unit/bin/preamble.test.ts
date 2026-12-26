// R6 preamble: syntax must stay ES2015 (plus import()), and the version gate must refuse old Node
// with WF-E304 / exit 3, or allow + notice in hook mode.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { FR103 } from "../../harness/diagnostics.ts";

const PREAMBLE_PATH = new URL("../../../bin/wouldfail.cjs", import.meta.url);
const SOURCE = readFileSync(PREAMBLE_PATH, "utf8");

type Node = { type: string; start?: number | null; end?: number | null; [key: string]: unknown };

/** Constructs newer than ES2015, by AST shape. import() is the one allowed exception. */
function post2015(code: string): string[] {
  const ast = parse(code.replace(/^#!.*\n/, "\n"), { sourceType: "script" });
  const found: string[] = [];
  const visit = (node: Node): void => {
    const name = describeNode(node, code);
    if (name !== undefined) {
      found.push(name);
    }
  };
  walk(ast.program as unknown as Node, visit);
  return found;
}

function describeNode(node: Node, code: string): string | undefined {
  const op = node["operator"];
  switch (node.type) {
    case "OptionalMemberExpression":
    case "OptionalCallExpression":
    case "AwaitExpression":
    case "ClassProperty":
    case "ClassPrivateProperty":
    case "ClassPrivateMethod":
    case "PrivateName":
    case "StaticBlock":
    case "BigIntLiteral":
    case "ImportAttribute":
      return node.type;
    case "LogicalExpression":
      return op === "??" ? "nullish coalescing" : undefined;
    case "BinaryExpression":
      return op === "**" ? "exponent operator" : undefined;
    case "AssignmentExpression":
      return ["??=", "||=", "&&=", "**="].includes(String(op))
        ? `${String(op)} assignment`
        : undefined;
    case "CatchClause":
      return node["param"] === null ? "optional catch binding" : undefined;
    case "ObjectExpression":
    case "ObjectPattern":
      return hasType(node["properties"], ["SpreadElement", "RestElement"])
        ? "object spread/rest"
        : undefined;
    case "ForOfStatement":
      return node["await"] === true ? "for await" : undefined;
    case "RegExpLiteral":
      return regexFeature(String(node["pattern"]), String(node["flags"]));
    case "NumericLiteral":
      return code.slice(node.start ?? 0, node.end ?? 0).includes("_")
        ? "numeric separator"
        : undefined;
    case "CallExpression":
    case "NewExpression":
      return trailingComma(node["arguments"], node, code) ? "trailing comma in call" : undefined;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      if (node["async"] === true) {
        return "async function";
      }
      return trailingComma(node["params"], node["body"] as Node, code, true)
        ? "trailing comma in parameters"
        : undefined;
    default:
      return undefined;
  }
}

/** ES2018+ regex syntax: s/d/v flags, lookbehind, named groups and backreferences, \p{...}. */
function regexFeature(pattern: string, flags: string): string | undefined {
  const flag = [...flags].find((f) => "sdv".includes(f));
  if (flag !== undefined) {
    return `regex flag ${flag}`;
  }
  // Only count a construct that is not itself escaped (an even run of backslashes before it).
  const unescaped = (construct: string) => new RegExp(String.raw`(?:^|[^\\])(?:\\\\)*${construct}`);
  if (unescaped(String.raw`\(\?<[=!]`).test(pattern)) {
    return "regex lookbehind";
  }
  if (unescaped(String.raw`\(\?<`).test(pattern) || unescaped(String.raw`\\k<`).test(pattern)) {
    return "regex named group";
  }
  return unescaped(String.raw`\\[pP]\{`).test(pattern) ? "regex property escape" : undefined;
}

function hasType(list: unknown, types: string[]): boolean {
  return Array.isArray(list) && list.some((item: Node) => types.includes(item.type));
}

/** True if a comma follows the last element before the closing token. */
function trailingComma(list: unknown, owner: Node, code: string, ownerIsBody = false): boolean {
  if (!Array.isArray(list) || list.length === 0) {
    return false;
  }
  const last = list[list.length - 1] as Node;
  const stop = ownerIsBody ? (owner.start ?? 0) : (owner.end ?? 0);
  const between = code
    .slice(last.end ?? 0, stop)
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  return /^\s*,/.test(between);
}

function walk(node: unknown, fn: (node: Node) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) {
      walk(child, fn);
    }
    return;
  }
  if (node === null || typeof node !== "object") {
    return;
  }
  const record = node as Node;
  if (typeof record.type === "string") {
    fn(record);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key !== "loc" && key !== "extra" && typeof value === "object") {
      walk(value, fn);
    }
  }
}

describe("preamble syntax", () => {
  it("uses no syntax newer than ES2015 except import()", () => {
    expect(post2015(SOURCE)).toEqual([]);
  });

  it("the checker itself catches each post-ES2015 construct", () => {
    const samples: Record<string, string> = {
      OptionalMemberExpression: "a?.b;",
      "nullish coalescing": "a ?? b;",
      "async function": "async function f() {}",
      "object spread/rest": "x = { ...y };",
      "optional catch binding": "try {} catch {}",
      "exponent operator": "a ** 2;",
      "trailing comma in call": "f(1, 2,\n);",
      "trailing comma in parameters": "function g(a, b,) {}",
      "numeric separator": "x = 1_000;",
      "regex flag s": "x = /a.b/s;",
      "regex flag d": "x = /a/d;",
      "regex flag v": "x = /[a]/v;",
      "regex lookbehind": "x = /(?<=a)b/;",
      "regex named group": "x = /(?<year>\\d{4})/;",
      "regex property escape": "x = /\\p{L}/u;",
    };
    for (const [name, code] of Object.entries(samples)) {
      expect(post2015(code), name).toContain(name);
    }
    expect(post2015("f(1, 2); function g(a, b) {} x = [1, 2,]; y = { a: 1, };")).toEqual([]);
    expect(post2015("x = /^v?(\\d+)\\.(\\d+)/giu; y = /\\(?<a/; z = /a(?=b)(?!c)/y;")).toEqual([]);
    expect(post2015("x = /(?<!a)b/;")).toContain("regex lookbehind");
    expect(post2015("x = /(?<n>a)\\k<n>/;")).toContain("regex named group");
  });
});

interface Outcome {
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
  imported: boolean;
}

/** Runs the preamble in a fresh context with a fake `process`. */
async function runPreamble(
  version: string,
  argv: string[],
  node: { execArgv?: string[]; env?: Record<string, string>; on?: string[] } = {},
): Promise<Outcome> {
  const outcome: Outcome = { stdout: "", stderr: "", exitCode: undefined, imported: false };
  const fakeProcess = {
    version,
    argv: ["node", "wouldfail", ...argv],
    execArgv: node.execArgv ?? [],
    env: node.env ?? {},
    stdout: { write: (s: string) => (outcome.stdout += s) },
    stderr: { write: (s: string) => (outcome.stderr += s) },
    set exitCode(code: number) {
      outcome.exitCode = code;
    },
    get exitCode(): number | undefined {
      return outcome.exitCode;
    },
    on: (event: string) => {
      node.on?.push(event);
    },
  };
  // import() inside vm rejects without a loader; the preamble must turn that into WF-E401 / exit 4.
  runInNewContext(SOURCE.replace(/^#!.*\n/, "\n"), {
    process: fakeProcess,
    JSON,
    String,
    Number,
    Error,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  outcome.imported =
    outcome.stderr.includes("could not load dist/cli.mjs") ||
    outcome.stdout.includes("its bundle could not be loaded") ||
    outcome.stderr.includes("its bundle could not be loaded");
  return outcome;
}

describe("no debugger entry (P8-W7, delta NB1)", () => {
  it("the first statement after the strict directive ignores SIGUSR1, for every entry", async () => {
    const code = SOURCE.split("\n").filter((line) => !/^\s*(\/\/|$|#!)/.test(line));
    expect(code[0]).toBe('"use strict";');
    expect(code[1]).toBe('process.on("SIGUSR1", () => {});');
    const events: string[] = [];
    await runPreamble("v24.14.0", ["--version"], { on: events });
    expect(events[0]).toBe("SIGUSR1");
  });

  it.each([
    [{ env: { NODE_OPTIONS: "--max-old-space-size=100 --inspect=0" } }, "--inspect"],
    [{ env: { NODE_OPTIONS: "--inspect-brk" } }, "--inspect-brk"],
    [{ execArgv: ["--debug-port=9229"] }, "--debug-port"],
  ])(
    "refuses %j: WF-E324 exit 3 for the CLI, a NOT MEASURED allow for the hook",
    async (node, flag) => {
      const cli = await runPreamble("v24.14.0", ["--version"], node);
      expect(cli.exitCode).toBe(3);
      expect(cli.stderr).toMatch(FR103);
      expect(cli.stderr).toContain(`WF-E324: the Node debugger is enabled for wouldfail (${flag})`);
      expect(cli.imported).toBe(false);
      const hook = await runPreamble("v24.14.0", ["hook", "claude"], node);
      expect(hook.exitCode).toBe(0);
      expect(JSON.parse(hook.stdout).systemMessage).toContain("NOT MEASURED: the Node debugger");
      expect(hook.imported).toBe(false);
    },
  );
});

describe("preamble version gate", () => {
  it.each(["v22.17.1", "v20.19.5", "v18.20.8", "v22.9.0", "v4.0.0", "garbage"])(
    "%s is refused with WF-E304 and exit 3",
    async (version) => {
      const out = await runPreamble(version, ["--version"]);
      expect(out.exitCode).toBe(3);
      expect(out.stdout).toBe("");
      expect(out.stderr).toMatch(FR103);
      expect(out.stderr).toContain(`WF-E304: Node >=22.18 required, found ${version}`);
      expect(out.imported).toBe(false);
    },
  );

  it.each([[["--debug", "hook", "claude"]], [["-q", "--", "hook", "claude"]]])(
    "finds hook mode after global flags: %j",
    async (argv) => {
      const out = await runPreamble("v20.19.5", argv);
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain('"systemMessage"');
    },
  );

  it.each([[["hook", "codex"]], [["-q", "--", "hook"]], [["hook", "cursor"]]])(
    "Codex or an unknown harness gets the notice on stderr only (OQ-07, review m8): %j",
    async (argv) => {
      const out = await runPreamble("v20.19.5", argv);
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain("Node >=22.18 required");
    },
  );

  it.each([[["--debug", "run", "hook", "claude"]], [["--fail-below", "abc", "hook", "claude"]]])(
    "treats any argv with the token hook as hook mode, before parsing (PLAN 3.6.8): %j",
    async (argv) => {
      const out = await runPreamble("v20.19.5", argv);
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain('"systemMessage"');
    },
  );

  it.each([[["--debug", "run", "hooks"]], [["doctor", "--context", "hook"]]])(
    "argv without the hook command is not hook mode: %j",
    async (argv) => {
      const out = await runPreamble("v20.19.5", argv);
      expect(out.exitCode).toBe(3);
      expect(out.stdout).toBe("");
    },
  );

  it.each([[["hook", "claude"]], [["--fail-below", "abc", "hook", "claude"]]])(
    "TC-HK-033: a bundle that cannot load still exits 0 in hook mode with a notice: %j",
    async (argv) => {
      const out = await runPreamble("v22.18.0", argv);
      expect(out.exitCode).toBe(0);
      expect(out.stderr).toBe("");
      const message = JSON.parse(out.stdout) as { systemMessage: string };
      expect(Object.keys(message)).toEqual(["systemMessage"]);
      expect(message.systemMessage).toContain("the stop was allowed");
    },
  );

  it("TC-HK-033 / review m8: for Codex the load-failure notice is on stderr, stdout empty", async () => {
    const out = await runPreamble("v22.18.0", ["--fail-below", "abc", "hook", "codex"]);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("the stop was allowed");
  });

  it("hook mode below the floor allows the stop with a notice and exits 0", async () => {
    const out = await runPreamble("v20.19.5", ["hook", "claude"]);
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toBe("");
    const message = JSON.parse(out.stdout) as { systemMessage: string };
    expect(Object.keys(message)).toEqual(["systemMessage"]);
    expect(message.systemMessage).toContain("Node >=22.18 required, found v20.19.5");
  });

  it.each(["v22.18.0", "v22.20.1", "v24.14.0", "v26.0.0"])(
    "%s passes the gate and loads the bundle",
    async (version) => {
      const out = await runPreamble(version, ["--version"]);
      expect(out.stderr).not.toContain("WF-E304");
      expect(out.imported).toBe(true);
      expect(out.exitCode).toBe(4);
    },
  );
});
