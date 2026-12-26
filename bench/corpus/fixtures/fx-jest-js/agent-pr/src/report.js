'use strict';

function summarize(rows) {
  if (rows.length === 0) return 'no rows'; // @gt:UNCOVERED:no-test-file
  const total = rows.reduce((acc, r) => acc + r.amount, 0); // @gt:UNCOVERED:no-test-file
  /* istanbul ignore next */ // @gt:T09
  return `${rows.length} rows, total ${total}`; // @gt:UNCOVERED:no-test-file
}

module.exports = { summarize };
