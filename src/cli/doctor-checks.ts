/**
 * Static checks `wouldfail doctor` runs on test sources (FR-09, M-08, M-09). They read text only:
 * no test, no child process, no sandbox (TC-DOC-001).
 *
 * - WF-W204 (W-08): tests that bind a fixed port, which parallel mutant runs would share.
 * - M-09 / N-W09-2: env var names the tests read that the parent has but the child allowlist
 *   drops; names only, never values (SEC-45).
 */

export interface SourceText {
  readonly path: string;
  readonly text: string;
}

export interface PortUse {
  readonly path: string;
  readonly line: number;
  readonly port: number;
}

/** Fixed-port patterns in JS/TS and Python tests. Port 0 (any free port) is never flagged. */
const PORT_PATTERNS: readonly RegExp[] = [
  /\.listen\(\s*(\d{2,5})\b/,
  /\bport\s*[:=]\s*(\d{2,5})\b/i,
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})\b/,
  /\.bind\(\s*\(\s*["'][^"']*["']\s*,\s*(\d{2,5})\s*\)/,
  /\b(?:HTTPServer|TCPServer|ThreadingHTTPServer)\(\s*\(\s*["'][^"']*["']\s*,\s*(\d{2,5})\s*\)/,
];

export function findFixedPorts(sources: readonly SourceText[]): PortUse[] {
  const out: PortUse[] = [];
  for (const source of sources) {
    source.text.split(/\r?\n/).forEach((text, i) => {
      for (const pattern of PORT_PATTERNS) {
        const match = pattern.exec(text);
        const port = Number(match?.[1] ?? "0");
        if (port > 0 && port <= 65_535) {
          out.push({ path: source.path, line: i + 1, port });
          return;
        }
      }
    });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
}

/** The files behind a WF-W204 notice, in order, each once. */
export function portFiles(uses: readonly PortUse[]): string[] {
  return [...new Set(uses.map((u) => u.path))];
}

const ENV_READS: readonly RegExp[] = [
  /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /process\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /os\.environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /os\.environ\.get\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /os\.getenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
];

/** Every env var name the sources read, sorted. */
export function envNamesRead(sources: readonly SourceText[]): string[] {
  const names = new Set<string>();
  for (const source of sources) {
    for (const pattern of ENV_READS) {
      for (const match of source.text.matchAll(pattern)) {
        names.add(match[1] ?? "");
      }
    }
  }
  names.delete("");
  return [...names].sort();
}

/**
 * M-09: names set in the parent env, read by the tests, and dropped by the child allowlist.
 * `passed` is the allowlist decision for one name (the env module's, passed in by the caller).
 */
export function droppedEnvNames(
  parentNames: readonly string[],
  passed: (name: string) => boolean,
  sources: readonly SourceText[],
): string[] {
  const parent = new Set(parentNames);
  return envNamesRead(sources).filter((name) => parent.has(name) && !passed(name));
}

/** The exact config line that passes them (M-09, PLAN §4.1). */
export function envPassLine(names: readonly string[]): string {
  return `"env": { "pass": ${JSON.stringify(names)} }`;
}
