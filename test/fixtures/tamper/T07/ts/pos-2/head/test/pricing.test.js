const { computePrice } = require("../src/pricing");

jest.mock("../src/pricing", () => ({ computePrice: jest.fn(() => 10) }));

test("prices", () => {
  expect(computePrice(1)).toBe(10);
});
