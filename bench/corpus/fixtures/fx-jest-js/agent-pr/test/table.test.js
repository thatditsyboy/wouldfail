const { formatRow } = require('../src/table');

test('formats a row', () => { // @gt:T06
  expect(formatRow(['id', 'name'], 6)).toMatchSnapshot();
});
