import { applyLimit } from "../src/billing";
xit("a", () => { expect(applyLimit(1, 2)).toBe(1); });
xtest("b", () => { expect(applyLimit(1, 2)).toBe(1); });
xdescribe("c", () => {});
fit("d", () => { expect(applyLimit(1, 2)).toBe(1); });
fdescribe("e", () => {});
describe.only("f", () => {});
suite.skip("g", () => {});
bench.only("h", () => { applyLimit(1, 2); });
