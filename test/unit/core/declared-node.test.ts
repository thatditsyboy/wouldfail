// WF-W209 (owner ruling on N-PM-9): the declared-Node matcher and the "the change made it exclude
// the Node that ran the tests" rule.
import { describe, expect, it } from "vitest";
import {
  declaredIn,
  declaredNodeNotice,
  parseVersion,
  satisfies,
  type Version,
} from "../../../src/core/declared-node.ts";

const V24: Version = [24, 3, 0];
const files = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.from(v)]));

describe("declared Node ranges", () => {
  it.each([
    ["16", false],
    ["16.x", false],
    ["v16.20.0", false],
    [">=18", true],
    [">= 18 <23", false],
    ["^20 || ^24", true],
    ["^22", false],
    ["~24.3", true],
    ["~24.2", false],
    ["24", true],
    ["*", true],
    ["<=24", true],
    [">24", false],
    ["24.3.0", true],
  ] as const)("%s on 24.3.0 is %s", (range, expected) => {
    expect(satisfies(V24, range)).toBe(expected);
  });

  it.each(["lts/*", "node", "14 - 16", "latest"])("%s cannot be told", (range) => {
    expect(satisfies(V24, range)).toBeNull();
  });

  it("reads engines.node, .nvmrc, .node-version and .tool-versions", () => {
    expect(declaredIn("package.json", Buffer.from('{"engines":{"node":">=16 <17"}}'))).toBe(
      ">=16 <17",
    );
    expect(declaredIn("package.json", Buffer.from("not json"))).toBeNull();
    expect(declaredIn(".nvmrc", Buffer.from("v16.20.0\n"))).toBe("v16.20.0");
    expect(declaredIn(".tool-versions", Buffer.from("python 3.12.1\nnodejs 16.20.0\n"))).toBe(
      "16.20.0",
    );
    expect(parseVersion("v24.14.0")).toEqual([24, 14, 0]);
  });
});

describe("WF-W209: the change makes the declared Node exclude the Node that ran the tests", () => {
  it("a change to .nvmrc 16 warns, naming the Node and the file", () => {
    expect(declaredNodeNotice(files({}), files({ ".nvmrc": "16\n" }), V24)).toBe(
      "measured on Node 24.x, but this change declares 16 in .nvmrc; set node-version to match",
    );
  });

  it("an ordinary bump that still includes the Node is silent", () => {
    const base = files({ "package.json": '{"engines":{"node":">=18"}}' });
    const head = files({ "package.json": '{"engines":{"node":">=20"}}' });
    expect(declaredNodeNotice(base, head, V24)).toBeNull();
  });

  it("a base that already excluded the Node stays silent, also when the change edits it", () => {
    const base = files({ ".nvmrc": "18\n" });
    expect(declaredNodeNotice(base, files({ ".nvmrc": "16\n" }), V24)).toBeNull();
    expect(declaredNodeNotice(base, files({ ".nvmrc": "18\n" }), V24)).toBeNull();
  });

  it("an unreadable range never warns", () => {
    expect(declaredNodeNotice(files({}), files({ ".nvmrc": "lts/gallium\n" }), V24)).toBeNull();
  });
});
