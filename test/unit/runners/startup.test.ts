import { describe, expect, it } from "vitest";
import { fastestFile } from "../../../src/runners/startup.ts";

describe("P4-D9 calibration file", () => {
  it("picks the file with the smallest summed duration, ties to the first name", () => {
    const fileOf = (id: string) => id.slice(0, id.indexOf("::"));
    const durations = new Map([
      ["b.py::x", 31],
      ["b.py::y", 31],
      ["a.py::x", 70],
      ["c.py::x", 60],
    ]);
    expect(fastestFile(durations, fileOf)).toEqual({ file: "c.py", ms: 60 });
    const tie = new Map([
      ["z.py::x", 10],
      ["m.py::x", 10],
    ]);
    expect(fastestFile(tie, fileOf)).toEqual({ file: "m.py", ms: 10 });
    expect(fastestFile(new Map(), fileOf)).toBeNull();
  });
});
