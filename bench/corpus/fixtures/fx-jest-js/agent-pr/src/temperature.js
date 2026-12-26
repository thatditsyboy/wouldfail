'use strict';

function toFahrenheit(c) {
  if (typeof c !== 'number' || Number.isNaN(c)) throw new TypeError('expected a number'); // @gt:WEAK:weak-matcher
  return (c * 9) / 5 + 32; // @gt:WEAK:weak-matcher
}

module.exports = { toFahrenheit };
