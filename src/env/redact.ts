/**
 * Secret redaction (SEC-41, NFR-15). Captured child output and every string headed for a report
 * pass through here: known token formats, PEM private keys, JWT shapes, and the exact values of
 * parent env vars the allowlist dropped. Linear-time patterns only (SEC-72): no nested
 * quantifiers, and the input is capped before matching.
 */
import { isSecretLike } from "./allowlist.ts";

export const REDACTED = "[redacted]";

/** Longest text the redactor looks at; anything longer is cut first (SEC-72). */
export const MAX_REDACT_INPUT = 1024 * 1024;

/**
 * The PEM header as runners print it: plain, with spaces URL-encoded (`%20`, `+`) or replaced
 * by `_` (pytest IDs), and the body with real or written-out newlines (`\n`, `%0A`).
 */
const PEM_HEAD = String.raw`-----BEGIN(?: |%20|\+|_)[A-Z0-9 +_%]{0,60}PRIVATE(?: |%20|\+|_)KEY-----`;
const PEM_TAIL = String.raw`-----END(?: |%20|\+|_)[A-Z0-9 +_%]{0,60}PRIVATE(?: |%20|\+|_)KEY-----`;

const PATTERNS: readonly RegExp[] = [
  new RegExp(`${PEM_HEAD}[\\s\\S]{0,8192}?${PEM_TAIL}`, "g"),
  // A key cut before its END line (a capped ID or a log tail): the header and every body
  // character after it, so no half of the key survives.
  new RegExp(`${PEM_HEAD}[A-Za-z0-9+/=\\s\\\\%]{0,8192}`, "g"),
  // No word boundary before the distinctive prefixes (TC-SEC-124): test IDs glue a token to a
  // name (`login_ghp_...`, `x` padding before a cut), and URL-encoding puts `%3D` before a JWT.
  /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}/g,
  /github_pat_[A-Za-z0-9_]{20,255}/g,
  /npm_[A-Za-z0-9]{20,255}/g,
  /sk-ant-[A-Za-z0-9_-]{10,255}/g,
  // `sk-` and `AKIA` also start ordinary words (`disk-`, `task-`), so a letter or digit before
  // them still means "not a key".
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,255}/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  /xox[abpr]-[A-Za-z0-9-]{10,255}/g,
  /eyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}/g,
];

/** Values shorter than this are not replaced: `1` or `true` would blank out every message. */
const MIN_VALUE_LENGTH = 6;

export type Redactor = (text: string) => string;

/**
 * A redactor for one run. `secretValues` are the parent values of dropped names that look like
 * credentials, plus anything else the caller knows is secret; they are replaced by exact match.
 */
export function createRedactor(secretValues: readonly string[]): Redactor {
  const values = [...new Set(secretValues)]
    .filter((value) => value.length >= MIN_VALUE_LENGTH)
    .sort((a, b) => b.length - a.length);
  return (input: string) => {
    let text = input.length > MAX_REDACT_INPUT ? input.slice(-MAX_REDACT_INPUT) : input;
    for (const value of values) {
      text = text.split(value).join(REDACTED);
    }
    for (const pattern of PATTERNS) {
      text = text.replace(pattern, REDACTED);
    }
    return text;
  };
}

/**
 * The values to redact by exact match: every parent value of a name the allowlist dropped (SEC-41
 * says "every env var denied"), so a test that prints `process.env` from memory of the parent
 * cannot leak it, plus secret-like names the user passed on purpose.
 */
export function secretValuesOf(
  parent: Readonly<Record<string, string | undefined>>,
  dropped: readonly string[],
  passedSecrets: readonly string[],
): string[] {
  const out: string[] = [];
  for (const name of [...dropped, ...passedSecrets]) {
    const value = parent[name];
    if (value !== undefined && (isSecretLike(name) || dropped.includes(name))) {
      out.push(value);
    }
  }
  return out;
}

/** Failure messages in the JSON report: redacted, one block, at most 500 characters (NFR-15). */
export function reportMessage(redact: Redactor, message: string, max = 500): string {
  const clean = redact(message);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
