import { describe, expect, it } from "vitest";
import {
  createRedactor,
  MAX_REDACT_INPUT,
  REDACTED,
  reportMessage,
  secretValuesOf,
} from "../../../src/env/redact.ts";

describe("redaction (SEC-41, TC-SEC-051)", () => {
  const redact = createRedactor(["super-secret-value"]);

  it.each([
    ["ghp_", `ghp_${"a".repeat(36)}`],
    ["github_pat_", `github_pat_${"A1_".repeat(20)}`],
    ["npm_", `npm_${"b".repeat(36)}`],
    ["sk-ant-", "sk-ant-api03-abcdefghijklmnop"],
    ["sk-", "sk-abcdefghijklmnopqrstuv"],
    ["AKIA", "AKIAABCDEFGHIJKLMNOP"],
    ["xoxb-", "xoxb-1234567890-abcdef"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXZhbHVl"],
    ["PEM", "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----"],
    ["denied value", "super-secret-value"],
  ])("redacts %s", (_label, secret) => {
    const out = redact(`before ${secret} after`);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
    expect(out.startsWith("before ")).toBe(true);
  });

  it("keeps short values and ordinary text", () => {
    const r = createRedactor(["1", "true"]);
    expect(r("expected true to be 1")).toBe("expected true to be 1");
  });

  it("TC-SEC-079: a 1 MB line is capped and redacted quickly", () => {
    const line = `${"a".repeat(2 * MAX_REDACT_INPUT)}!`;
    const start = performance.now();
    const out = redact(line);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(out.length).toBeLessThanOrEqual(MAX_REDACT_INPUT);
  });

  it("NFR-15: report messages are at most 500 characters", () => {
    const message = reportMessage(redact, "x".repeat(2000));
    expect(message.length).toBe(500);
  });

  it("collects dropped values and passed secrets, nothing else", () => {
    const parent = { A_TOKEN: "t", PATH: "/bin", FOO: "bar", MY_PASSWORD: "pw" };
    expect(secretValuesOf(parent, ["A_TOKEN", "FOO"], ["MY_PASSWORD"]).sort()).toEqual(
      ["bar", "pw", "t"].sort(),
    );
  });
});
