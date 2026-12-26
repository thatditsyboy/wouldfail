/**
 * Child environment (SEC-40, 02 §2.7, A14/R27). A child gets only allowlisted names from the
 * parent, the names the user passed (`env.pass` / `--pass-env`), and the values wouldfail sets.
 * Every name is checked on its own after glob expansion (Phase 1 review M4, TC-SEC-108b): a
 * hard-denied name never reaches a child whatever pattern admitted it. Values are copied, never
 * logged; the result carries names only for diagnostics (SEC-45).
 */
import { randomBytes } from "node:crypto";
import { globMatches, isHardDenied } from "../core/env-names.ts";

/** Always passed when set (SEC-40). `*` is a prefix wildcard. */
export const ALWAYS_PASSED: readonly string[] = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "LC_*",
  "TZ",
]);

/** Toolchain and version-manager names interpreters need to resolve (SEC-40). */
export const TOOLCHAIN: readonly string[] = Object.freeze([
  "NVM_DIR",
  "NVM_BIN",
  "VOLTA_HOME",
  "PNPM_HOME",
  "COREPACK_HOME",
  "FNM_*",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "MISE_*",
  "PYENV_ROOT",
  "PYENV_VERSION",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "CONDA_DEFAULT_ENV",
  "UV_*",
]);

/** Injection vectors dropped unless the user passes them by exact name or glob (SEC-40). */
export const DROPPED_BY_DEFAULT: readonly string[] = Object.freeze([
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
]);

const SECRET_INFIX = ["TOKEN", "SECRET", "PASSWORD", "PASSWD", "API_KEY", "CREDENTIAL"];
const SECRET_PREFIX = [
  "AWS_",
  "AZURE_",
  "GOOGLE_",
  "GCP_",
  "ANTHROPIC_",
  "OPENAI_",
  "NPM_CONFIG__AUTH",
  "NODE_AUTH_TOKEN",
  "DOCKER_",
];

/**
 * Denied by default, passable only with an explicit pass plus a printed warning (SEC-40): names
 * that look like credentials. Compared upper-case.
 */
export function isSecretLike(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    SECRET_INFIX.some((infix) => upper.includes(infix)) ||
    upper.endsWith("_KEY") ||
    SECRET_PREFIX.some((prefix) => upper.startsWith(prefix))
  );
}

/** A name that would identify the tool to a test (A14, AI T12, TC-SEL-023). */
function identifiesTool(name: string): boolean {
  return name.toLowerCase().includes("wouldfail");
}

const matchesAny = (patterns: readonly string[], name: string) =>
  patterns.some((pattern) => globMatches(pattern, name));

export interface ChildEnvInput {
  readonly parent: Readonly<Record<string, string | undefined>>;
  /** Validated `env.pass` patterns (config and `--pass-env`). */
  readonly pass: readonly string[];
  /** Values wouldfail sets; they win over inherited values of the same name. */
  readonly fixed: Readonly<Record<string, string>>;
}

export interface ChildEnv {
  readonly env: Readonly<Record<string, string>>;
  /** Parent names that were not passed, sorted (M-09 diagnostics, SEC-41 redaction). */
  readonly dropped: readonly string[];
  /** Secret-like names passed because the user asked for them: each gets a warning. */
  readonly secretPassed: readonly string[];
}

/** Why a parent name is or is not passed. Pure, so the matrix can be unit-tested name by name. */
export function decideName(
  name: string,
  pass: readonly string[],
): "pass" | "pass-secret" | "drop" | "hard-denied" {
  if (isHardDenied(name)) {
    return "hard-denied";
  }
  if (identifiesTool(name)) {
    return "drop";
  }
  const asked = matchesAny(pass, name);
  if (asked) {
    return isSecretLike(name) ? "pass-secret" : "pass";
  }
  if (isSecretLike(name) || DROPPED_BY_DEFAULT.includes(name)) {
    return "drop";
  }
  return matchesAny(ALWAYS_PASSED, name) || matchesAny(TOOLCHAIN, name) ? "pass" : "drop";
}

const INSPECTOR_FLAG = /^--(inspect|debug)/;

/**
 * P8-W7: NODE_OPTIONS without `--inspect*` or `--debug*` flags (with the separate value of
 * `--inspect-port`/`--debug-port`), or null when nothing is left. A child never gets the Node
 * debugger, even when the user passes NODE_OPTIONS.
 */
export function withoutInspector(value: string): string | null {
  const words = value.split(/\s+/).filter((word) => word !== "");
  const kept: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    if (INSPECTOR_FLAG.test(word)) {
      if (/^--(inspect|debug)-port$/.test(word)) {
        i++;
      }
      continue;
    }
    kept.push(word);
  }
  return kept.length === 0 ? null : kept.join(" ");
}

/** Builds a child environment. Nothing is inherited implicitly. */
export function buildChildEnv(input: ChildEnvInput): ChildEnv {
  const env: Record<string, string> = {};
  const dropped: string[] = [];
  const secretPassed: string[] = [];
  for (const name of Object.keys(input.parent).sort()) {
    const value = input.parent[name];
    if (value === undefined) {
      continue;
    }
    const decision = decideName(name, input.pass);
    if (decision === "pass" || decision === "pass-secret") {
      // A passed NODE_OPTIONS loses its debugger flags below (P8-W7).
      env[name] = value;
      if (decision === "pass-secret") {
        secretPassed.push(name);
      }
    } else {
      dropped.push(name);
    }
  }
  for (const [name, value] of Object.entries(input.fixed)) {
    if (isHardDenied(name) || identifiesTool(name)) {
      throw new Error(`internal: wouldfail may not set ${name} in a child env`);
    }
    env[name] = value;
  }
  const options = env["NODE_OPTIONS"];
  if (options !== undefined) {
    const kept = withoutInspector(options);
    if (kept === null) {
      delete env["NODE_OPTIONS"];
    } else {
      env["NODE_OPTIONS"] = kept;
    }
  }
  return { env, dropped, secretPassed };
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** A random env var name: `_` then 9 upper-case letters or digits (R27). */
export function randomEnvName(random: (size: number) => Buffer = randomBytes): string {
  const bytes = random(9);
  let name = "_";
  for (const byte of bytes) {
    name += ALPHABET[byte % ALPHABET.length];
  }
  return name;
}

/** A random hex token for marker values and file names. */
export function randomToken(random: (size: number) => Buffer = randomBytes, bytes = 12): string {
  return random(bytes).toString("hex");
}

const MAX_DIAGNOSTIC_NAMES = 20;

export interface EnvDiagnostic {
  /** Dropped names to suggest, sorted, at most 20; hard-denied names are never suggested. */
  readonly names: readonly string[];
  /** True when the failing output referenced these names (otherwise every dropped name, capped). */
  readonly referenced: boolean;
  /** The exact config line to add (M-09). */
  readonly configLine: string;
  /** The same as flags. */
  readonly flags: string;
}

/**
 * M-09 env diagnostics for a red baseline in the sandbox: the dropped parent names that the
 * failing output mentions, or, when it mentions none, every dropped name, capped at 20. Names
 * only; values are never read here.
 */
export function envDiagnostic(dropped: readonly string[], output: string): EnvDiagnostic | null {
  const candidates = dropped.filter((name) => !isHardDenied(name) && !identifiesTool(name));
  if (candidates.length === 0) {
    return null;
  }
  const referenced = candidates.filter((name) => mentions(output, name));
  const names = (referenced.length > 0 ? referenced : candidates).slice(0, MAX_DIAGNOSTIC_NAMES);
  return {
    names,
    referenced: referenced.length > 0,
    configLine: `"env": {"pass": [${names.map((n) => JSON.stringify(n)).join(",")}]}`,
    flags: names.map((n) => `--pass-env ${n}`).join(" "),
  };
}

/** True when `name` appears in `text` as a whole identifier. */
function mentions(text: string, name: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(name, from);
    if (at < 0) {
      return false;
    }
    const before = text[at - 1] ?? " ";
    const after = text[at + name.length] ?? " ";
    if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
      return true;
    }
    from = at + 1;
  }
}
