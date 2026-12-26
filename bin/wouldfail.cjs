#!/usr/bin/env node
// R6 preamble. This file must parse and run on old Node releases so it can explain itself, so it
// uses ES2015 syntax only (no trailing commas in calls, no ?., ??, async, spread in objects...).
// The single later construct is the dynamic import() at the end, which every Node release since 10
// parses. test/unit/bin/preamble.test.ts enforces both rules.
// Exit codes and message shape: PLAN §4.2 (WF-E304, exit 3) and FR-103.
"use strict";

// P8-W7 (delta NB1): before anything else. A SIGUSR1 listener keeps Node from opening its
// inspector, so a test cannot signal this process into running its code. Every entry (CLI, hook,
// doctor) passes through here.
process.on("SIGUSR1", () => {});

const MIN_VERSION = [22, 18, 0];
const DOCS = "https://github.com/thatditsyboy/wouldfail/blob/main/docs/errors.md";
const ISSUE_URL = "https://github.com/thatditsyboy/wouldfail/issues/new?template=bug.yml";

/**
 * @param {string} text
 * @returns {number[] | null}
 */
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text));
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** @param {number[] | null} current */
function isBelowFloor(current) {
  if (current === null) {
    return true;
  }
  for (let i = 0; i < 3; i++) {
    const have = current[i] || 0;
    const need = MIN_VERSION[i] || 0;
    if (have !== need) {
      return have < need;
    }
  }
  return false;
}

/**
 * Hook mode is decided before anything is parsed: the token `hook` anywhere in argv (except as
 * the value of the internal `--context` flag). A hook must
 * never exit non-zero (exit 2 on a Stop event means "keep working"), so a bad flag value next to
 * it, `--fail-below abc hook claude`, must still be handled as a hook (PLAN §3.6.8).
 * @param {string[]} argv
 * @returns {boolean}
 */
function isHook(argv) {
  for (let i = 0; i < argv.length; i++) {
    // `--context hook` is the internal flag's value, not the hook command.
    if (String(argv[i]) === "hook" && (i === 0 || String(argv[i - 1]) !== "--context")) {
      return true;
    }
  }
  return false;
}

/**
 * The harness named after `hook`, or null.
 * @param {string[]} argv
 * @returns {string | null}
 */
function harnessOf(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (String(argv[i]) === "hook" && (i === 0 || String(argv[i - 1]) !== "--context")) {
      return i + 1 < argv.length ? String(argv[i + 1]) : null;
    }
  }
  return null;
}

/**
 * The hook's answer when wouldfail itself cannot run: allow the stop, tell the human (D10). One
 * channel per harness (OQ-07, review m8): Claude Code gets `systemMessage` on stdout; Codex, or
 * an unknown harness, gets stderr and an empty stdout (plain stdout text is invalid on a Codex
 * Stop).
 * @param {string} notice
 * @param {string[]} argv
 */
function hookAllow(notice, argv) {
  if (harnessOf(argv) === "claude") {
    process.stdout.write(`${JSON.stringify({ systemMessage: notice })}\n`);
  } else {
    process.stderr.write(`${notice}\n`);
  }
  return 0;
}

/**
 * @param {string} found
 * @param {string[]} argv
 * @returns {number}
 */
function refuse(found, argv) {
  const what = `Node >=22.18 required, found ${found}`;
  if (isHook(argv)) {
    // Hooks never exit non-zero and never trap the agent: allow the stop with a notice (R6).
    return hookAllow(
      `wouldfail: ${what}. The test-strength check was skipped; upgrade Node.`,
      argv
    );
  }
  process.stderr.write(
    `wouldfail: error WF-E304: ${what}\n` +
      "  fix:  install Node 22.18 or newer, for example `nvm install 22`\n" +
      `  docs: ${DOCS}#wf-e304\n`
  );
  return 3;
}

/**
 * P8-W7: the Node inspector must not be on for wouldfail itself (`--inspect*` or `--debug*` in
 * the command line or NODE_OPTIONS, or an inspector already listening). The name of the flag, or
 * null when there is none.
 * @returns {string | null}
 */
function inspectorFlag() {
  const words = process.execArgv.concat(String(process.env["NODE_OPTIONS"] || "").split(/\s+/));
  for (let i = 0; i < words.length; i++) {
    const word = String(words[i]);
    if (/^--(inspect|debug)/.test(word)) {
      return String(word.split("=")[0]);
    }
  }
  try {
    if (require("node:inspector").url() !== undefined) {
      return "an open inspector";
    }
  } catch (_error) {
    // A Node built without the inspector has none to open. (No optional catch binding: ES2015.)
  }
  return null;
}

/**
 * @param {string} flag
 * @param {string[]} argv
 * @returns {number}
 */
function refuseInspector(flag, argv) {
  const what = `the Node debugger is enabled for wouldfail (${flag})`;
  if (isHook(argv)) {
    return hookAllow(
      `wouldfail: NOT MEASURED: ${what}, so the check was refused and the stop was allowed. Remove the flag from NODE_OPTIONS.`,
      argv
    );
  }
  process.stderr.write(
    `wouldfail: error WF-E324: ${what}\n` +
      "  fix:  remove --inspect and --debug flags from NODE_OPTIONS and the node command line\n" +
      `  docs: ${DOCS}#wf-e324\n`
  );
  return 3;
}

/** @param {unknown} error */
function onLoadFailure(error) {
  const detail = error instanceof Error ? error.message : String(error);
  if (isHook(process.argv.slice(2))) {
    // PLAN §3.6.8: a hook exits 0 even when the bundle cannot load (TC-HK-033).
    process.exitCode = hookAllow(
      "wouldfail: the installed package is incomplete (its bundle could not be loaded), so the stop was allowed. Reinstall wouldfail.",
      process.argv.slice(2)
    );
    return;
  }
  process.stderr.write(
    `wouldfail: error WF-E401: internal error: could not load dist/cli.mjs (${detail})\n` +
      `  fix:  report it at ${ISSUE_URL}\n` +
      `  docs: ${DOCS}#wf-e401\n`
  );
  process.exitCode = 4;
}

const found = process.version;
const args = process.argv.slice(2);
const debuggerFlag = isBelowFloor(parseVersion(found)) ? null : inspectorFlag();
if (isBelowFloor(parseVersion(found))) {
  process.exitCode = refuse(found, args);
} else if (debuggerFlag !== null) {
  process.exitCode = refuseInspector(debuggerFlag, args);
} else if (isHook(args)) {
  // The hook never exits non-zero, whatever happens after this point.
  process.on("uncaughtException", () => {
    process.exitCode = 0;
  });
  process.on("unhandledRejection", () => {
    process.exitCode = 0;
  });
  process.on("exit", () => {
    process.exitCode = 0;
  });
  // A variable specifier keeps the type checker from following into the generated bundle.
  const hookEntry = "../dist/hook.mjs";
  import(hookEntry).catch(onLoadFailure);
} else {
  const entry = "../dist/cli.mjs";
  import(entry).catch(onLoadFailure);
}
