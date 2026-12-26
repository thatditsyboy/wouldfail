'use strict';

function checksum(xs) {
  return xs.reduce((acc, x) => (acc * 31 + x) % 1000003, 7);
}

module.exports = { checksum };
