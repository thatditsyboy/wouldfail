/**
 * Compiles a regex that comes from the repository (jest `testPathIgnorePatterns`,
 * `moduleNameMapper` keys) only when it cannot backtrack exponentially (SEC-72): no back
 * references, no lookarounds and no quantifier on a group that itself holds a quantifier or an
 * alternation. Anything else is refused (null), and inputs are capped at 4,096 characters.
 */

const MAX_PATTERN = 512;
const QUANTIFIER = /[*+?{]/;

function unsafe(pattern: string): boolean {
  if (/\\[1-9]|\(\?<?[=!]|\\k</.test(pattern)) {
    return true;
  }
  const stack: Array<{ risky: boolean }> = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      inClass = c !== "]";
      continue;
    }
    if (c === "[") {
      inClass = true;
    } else if (c === "(") {
      stack.push({ risky: false });
    } else if (c === ")") {
      const group = stack.pop();
      const next = pattern[i + 1] ?? "";
      if (group?.risky === true && QUANTIFIER.test(next)) {
        return true;
      }
      if (stack.length > 0 && (group?.risky === true || QUANTIFIER.test(next))) {
        (stack[stack.length - 1] as { risky: boolean }).risky = true;
      }
    } else if ((QUANTIFIER.test(c ?? "") || c === "|") && stack.length > 0) {
      (stack[stack.length - 1] as { risky: boolean }).risky = true;
    }
  }
  return false;
}

export function safeRegex(pattern: string, flags = ""): { test(input: string): boolean } | null {
  if (pattern.length > MAX_PATTERN || unsafe(pattern)) {
    return null;
  }
  try {
    const re = new RegExp(pattern, flags.replace(/[gy]/g, ""));
    return { test: (input) => re.test(input.slice(0, 4096)) };
  } catch {
    return null;
  }
}
