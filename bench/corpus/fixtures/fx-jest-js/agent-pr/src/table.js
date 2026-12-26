'use strict';

function formatCell(value, width) {
  const s = String(value);
  if (s.length > width) return s.slice(0, width - 1) + '~'; // @gt:WEAK:snapshot-only
  return s.padEnd(width, ' '); // @gt:STRONG
}

function formatRow(cols, width) {
  return cols.map((c) => formatCell(c, width)).join('|'); // @gt:STRONG
}

module.exports = { formatRow };
