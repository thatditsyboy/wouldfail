'use strict';

const add = (a, b) => a + b;
const sub = (a, b) => a - b;
const mul = (a, b) => a * b;
const div = (a, b) => a / b;

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function isEven(n) {
  return n % 2 === 0;
}

function pair(a, b) {
  return { first: a, second: b };
}

module.exports = { add, sub, mul, div, clamp, isEven, pair };
