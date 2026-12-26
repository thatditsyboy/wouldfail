/**
 * Mutant identity (FR-13, 02 §2.4.4): `fingerprint = <relpath>#<operator>#<hex8>`, where hex8 is
 * the first 8 hex digits of SHA-256 over relpath, operator, function, normalize(anchorText),
 * replacementText and occurrence, joined by NUL. Line numbers are not an input, so inserting
 * lines above a mutant leaves its fingerprint unchanged; renaming the file or the function
 * changes it.
 */
import { sha256Hex } from "../core/hash.ts";
import { type Candidate, priorityOf } from "../core/mutant-types.ts";

/** Collapses every whitespace run to one space and trims. */
export function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export const FINGERPRINT_PATTERN =
  /^[^#]+#(boundary|equality|logical|boolean|arithmetic|return|negate|delete|constant)#[0-9a-f]{8}$/;

/** Source order: span start, then operator priority, then replacement. */
export function sourceOrder(a: Candidate, b: Candidate): number {
  return (
    a.start - b.start ||
    priorityOf(a.operator) - priorityOf(b.operator) ||
    (a.replacement < b.replacement ? -1 : a.replacement > b.replacement ? 1 : 0)
  );
}

/**
 * Fingerprints for one file's candidates, in the order given. `occurrence` is the 0-based index
 * among candidates with equal values of every other field, counted in source order.
 */
export function fingerprints(path: string, candidates: readonly Candidate[]): string[] {
  const order = candidates.map((_, i) => i);
  order.sort((i, j) => sourceOrder(candidates[i] as Candidate, candidates[j] as Candidate));
  const seen = new Map<string, number>();
  const out: string[] = new Array<string>(candidates.length).fill("");
  for (const i of order) {
    const c = candidates[i] as Candidate;
    // The replacement is normalised too: a `negate` replacement embeds the test's own text, and
    // whitespace inside the anchor must not change the fingerprint (TC-MUT-050).
    const fields = [
      path,
      c.operator,
      c.function,
      normalize(c.anchorText),
      normalize(c.replacement),
    ];
    const key = fields.join("\0");
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const hex8 = sha256Hex([...fields, String(occurrence)].join("\0")).slice(0, 8);
    out[i] = `${path}#${c.operator}#${hex8}`;
  }
  return out;
}
