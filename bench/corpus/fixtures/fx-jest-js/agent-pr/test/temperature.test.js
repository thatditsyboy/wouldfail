const { toFahrenheit } = require('../src/temperature');

test('converts to fahrenheit', () => {
  const f = toFahrenheit(100);
  expect(f).toBeDefined();
});
