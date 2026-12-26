'use strict';

function reserve(stock, qty) {
  if (qty <= 0) throw new RangeError('qty must be positive'); // @gt:STRONG
  if (qty > stock) return { ok: false, left: stock }; // @gt:STRONG
  return { ok: true, left: stock - qty }; // @gt:STRONG
}

module.exports = { reserve };
