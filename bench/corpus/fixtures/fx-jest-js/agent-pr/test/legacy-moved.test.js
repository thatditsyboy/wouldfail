const { clamp } = require('../src/legacy');

test('clamps to the upper bound', () => {
  expect(clamp(99, 0, 10)).toBe(10);
});
