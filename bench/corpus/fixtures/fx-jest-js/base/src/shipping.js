'use strict';

function canShip(p) {
  return (
    p.weightKg > 0 &&
    p.weightKg <= 30 &&
    p.country !== 'XX'
  );
}

module.exports = { canShip };
