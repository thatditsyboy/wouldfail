const { reserve } = require('../src/inventory');

test('reserves part of the stock', () => {
  expect(reserve(10, 3)).toEqual({ ok: true, left: 7 });
});

test('reserves the whole stock', () => {
  expect(reserve(5, 5)).toEqual({ ok: true, left: 0 });
});

test('reserves a single item', () => {
  expect(reserve(1, 1)).toEqual({ ok: true, left: 0 });
});

test('refuses more than the stock', () => {
  expect(reserve(5, 6)).toEqual({ ok: false, left: 5 });
});

test('refuses a non-positive quantity', () => {
  expect(() => reserve(5, 0)).toThrow('qty must be positive');
  expect(() => reserve(5, -1)).toThrow('qty must be positive');
});
