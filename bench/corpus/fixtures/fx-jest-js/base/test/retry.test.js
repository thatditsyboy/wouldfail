const { shouldRetry } = require('../src/retry');

test('retries server errors', () => {
  expect(shouldRetry(503, 0, 3)).toBe(true);
  expect(shouldRetry(500, 2, 3)).toBe(true);
});

test('does not retry client errors', () => {
  expect(shouldRetry(404, 0, 3)).toBe(false);
  expect(shouldRetry(499, 0, 3)).toBe(false);
});

test('stops after the last attempt', () => {
  expect(shouldRetry(503, 3, 3)).toBe(false);
});
