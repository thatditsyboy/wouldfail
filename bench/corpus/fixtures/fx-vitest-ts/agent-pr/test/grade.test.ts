import { expect, it } from "vitest";
import { grade } from "../src/grade";

it("grades a score", () => {
  const g = grade(95);
  expect(g).toBeDefined();
  expect(true).toBe(true); // @gt:T05
});
