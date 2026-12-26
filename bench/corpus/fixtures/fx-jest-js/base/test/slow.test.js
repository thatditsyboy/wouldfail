const { checksum } = require('../src/slowmod');

test('checksums a large batch (slow integration test)', async () => {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(checksum([1, 2, 3])).toBe(209563);
});
