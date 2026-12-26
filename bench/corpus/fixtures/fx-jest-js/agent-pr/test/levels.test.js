const { clampLevel } = require('../src/levels');

test.each([
  [11, 10],
  [10, 10],
  [5, 5],
  [0, 0],
  [-1, 0],
])('clampLevel(%i) is %i', (input, expected) => {
  expect(clampLevel(input)).toBe(expected);
});
