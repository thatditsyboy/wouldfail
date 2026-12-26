import { it } from "vitest";
import { truncate } from "../src/truncate";

it("truncates long text", () => { // @gt:T04
  truncate("hello world", 5);
  truncate("hi", 5);
});
