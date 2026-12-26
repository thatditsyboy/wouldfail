const { canShip } = require('../src/shipping');

test('ships a parcel at the weight limit', () => {
  expect(canShip({ weightKg: 40, country: 'US' })).toBe(true);
});

test('refuses an overweight parcel to a blocked country', () => {
  expect(canShip({ weightKg: 41, country: 'XX' })).toBe(false);
});
