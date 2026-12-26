// Bundle entry (dist/cli.mjs). bin/wouldfail.cjs checks the Node version before importing this.
//
// Startup budget (Q9, R6, BT-12): `--version` and `--help` are answered here without loading the
// pipeline, the tamper engine or any language front end. Every other command imports the CLI
// dispatcher on demand, so esbuild puts it, and everything it needs, in a chunk that
// `--version` never parses (the same split as the Babel front end).
import { VERSION } from "../core/version.ts";

const argv = process.argv.slice(2);
const only = argv.length === 1 ? argv[0] : undefined;

if (only === "--version" || only === "-v") {
  process.stdout.write(`${VERSION}\n`);
} else if (only === "--help" || only === "-h") {
  const { helpText } = await import("./help.ts");
  process.stdout.write(helpText());
} else {
  /**
   * R-PM6 / P6-W3: everything a signal must stop before the process exits (children, roots, the
   * reaper, the demo's temp copy). A stack: every registered stop runs, the last one first, so the
   * demo's run is stopped before its copy is removed. One failing stop never skips the others.
   */
  const stops: Array<() => void> = [];
  const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
  for (const [signal, code] of Object.entries(SIGNAL_EXIT)) {
    process.on(signal, () => {
      for (const stop of stops.splice(0).reverse()) {
        try {
          stop();
        } catch {
          // Keep going: the exit code is the signal's, and the next stop may still clean up.
        }
      }
      process.exit(code);
    });
  }
  const [{ runCli }, { nodeTreeFs }, { spawnSyncPort }] = await Promise.all([
    import("./run-cli.ts"),
    import("../core/fs-port.ts"),
    import("../core/pipeline.ts"),
  ]);
  process.exitCode = await runCli(argv, {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    cwd: process.cwd(),
    env: process.env,
    fs: nodeTreeFs,
    proc: spawnSyncPort,
    isTTY: process.stdout.isTTY === true,
    stderrTTY: process.stderr.isTTY === true,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    onInterrupt: (stop) => {
      stops.push(stop);
    },
  });
}
