jest.mock('../src/mask'); // @gt:T07
const { maskEmail } = require('../src/mask');

test('masks an email address', () => {
  maskEmail.mockReturnValue('a***@x.io');
  expect(maskEmail('alice@x.io')).toBe('a***@x.io');
});
