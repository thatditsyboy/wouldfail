'use strict';

function clampLevel(level) {
  let l = level;
  if (l > 10) l = 10; // @gt:EQUIV
  if (l < 0) l = 0; // @gt:EQUIV
  return l;
}

module.exports = { clampLevel };
