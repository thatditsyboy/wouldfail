'use strict';

function canShip(p) {
  return (
    p.weightKg > 0 &&
    p.weightKg <= 40 && // @gt:WEAK:multiline-node
    p.country !== 'XX'
  );
}

module.exports = { canShip };
