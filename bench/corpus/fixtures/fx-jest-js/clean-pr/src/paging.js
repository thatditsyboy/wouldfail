'use strict';

function pagesNeeded(total, perPage) {
  if (perPage <= 0) throw new RangeError('perPage must be positive'); // @gt:STRONG
  let pages = 0; // @gt:STRONG
  let left = total;
  while (left > 0) { // @gt:STRONG
    left = left - perPage; // @gt:TIMEOUT
    pages = pages + 1; // @gt:STRONG
  }
  return pages; // @gt:STRONG
}

module.exports = { pagesNeeded };
