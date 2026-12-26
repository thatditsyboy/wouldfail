/**
 * Whether the breaks wouldfail makes in real JS/TS code are valid source (TC-MUT-098): every break
 * on every line of every file, parsed by Babel (what the planner asks) and by esbuild (what a test
 * runner does). Nothing is run and nothing is written. The Python half is py.py beside this file.
 *
 *   node bench/valid-breaks/js.mjs <checkout> <seconds> <dir>...
 *
 * <checkout> is a wouldfail source tree with its dependencies installed. Files are taken in a fixed
 * order that is spread over the tree, so a time limit still samples all of it. One line per
 * directory, then every kind of invalid break with one example.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join, resolve } from "node:path";

const [checkout = ".", seconds = "60", ...dirs] = process.argv.slice(2);
const root = resolve(checkout);
const { generateJs } = await import(join(root, "src/lang/js/generate.ts"));
const { OPERATOR_PRIORITY } = await import(join(root, "src/core/mutant-types.ts"));
const { transformSync } = createRequire(join(root, "package.json"))("esbuild");

const LOADERS = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx" };
const SOURCE = new Set([...Object.keys(LOADERS), ".js", ".jsx", ".mjs", ".cjs"]);
const SKIPPED = new Set(["node_modules", "dist", "build", "out", "coverage", ".git"]);
const MAX_BYTES = 60_000;

function* sources(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory() && !SKIPPED.has(name)) {
      yield* sources(path);
    } else if (stat?.isFile() && stat.size < MAX_BYTES && SOURCE.has(extname(name))) {
      yield path;
    }
  }
}

const spread = (path) => [...path].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

function esbuildReads(path, text) {
  try {
    transformSync(text, { loader: LOADERS[extname(path)] ?? "jsx", logLevel: "silent" });
    return true;
  } catch {
    return false;
  }
}

function sweep(dir) {
  const files = [...sources(resolve(dir))].sort((a, b) => spread(a) - spread(b));
  const until = performance.now() + Number(seconds) * 1000;
  const total = { files: 0, breaks: 0, babel: 0, esbuild: 0 };
  const kinds = new Map();
  for (const path of files) {
    if (performance.now() > until) {
      break;
    }
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n").map((_, i) => i + 1);
    const options = { operators: new Set(OPERATOR_PRIORITY), skipCalls: [] };
    const found = generateJs(path, text, lines, options);
    if (found.kind !== "ok") {
      continue;
    }
    total.files++;
    // esbuild cannot read every original (old decorators, Flow): then only Babel is asked.
    const both = esbuildReads(path, text);
    for (const c of found.candidates) {
      total.breaks++;
      const broken = text.slice(0, c.start) + c.replacement + text.slice(c.end);
      const parser =
        found.validate(broken) !== true
          ? "babel"
          : both && !esbuildReads(path, broken)
            ? "esbuild"
            : null;
      if (parser !== null) {
        total[parser]++;
        const kind = `${c.operator} -> ${c.replacement.slice(0, 40)} (${parser})`;
        const seen = kinds.get(kind) ?? { count: 0, example: `${path}:${c.anchor.line}` };
        kinds.set(kind, { ...seen, count: seen.count + 1 });
      }
    }
  }
  return { of: files.length, total, kinds };
}

for (const dir of dirs) {
  const { of, total, kinds } = sweep(dir);
  const { files, breaks, babel, esbuild } = total;
  process.stdout.write(
    `${dir}: ${files} of ${of} files, ${breaks} breaks, invalid for Babel ${babel}, for esbuild only ${esbuild}\n`,
  );
  for (const [kind, { count, example }] of kinds) {
    process.stdout.write(`  ${count} x ${kind}, for example ${example}\n`);
  }
}
