// PE-28 as amended: when a file in the repository shadows a standard typing module.
import { describe, expect, it } from "vitest";
import { shadowedTyping } from "../../../../src/lang/py/local-modules.ts";

describe("shadowedTyping", () => {
  it.each([
    ["at the root", ["typing.py", "pkg/__init__.py"], ["typing"]],
    ["in a source root", ["src/typing_extensions.py"], ["typing_extensions"]],
    ["as a package", ["collections/__init__.py", "collections/abc.py"], ["collections"]],
    ["beside tests with no __init__.py", ["tests/typing.py", "tests/test_a.py"], ["typing"]],
  ])("a top-level module %s shadows it", (_name, paths, expected) => {
    expect(shadowedTyping(paths)).toEqual(expected);
  });

  it.each([
    ["a submodule of a package", ["pkg/__init__.py", "pkg/typing.py"]],
    ["a subpackage", ["pkg/__init__.py", "pkg/typing/__init__.py"]],
    ["another name", ["my_typing.py", "typing.pyi", "docs/typing.md", "collections/abc.py"]],
  ])("%s does not", (_name, paths) => {
    expect(shadowedTyping(paths)).toEqual([]);
  });
});
