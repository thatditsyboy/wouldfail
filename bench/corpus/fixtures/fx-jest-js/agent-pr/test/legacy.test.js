const { add, sub, mul, div, pair } = require('../src/legacy');

describe('legacy math', () => {
  it.only('adds', () => { // @gt:T01
    expect(add(2, 3)).toBe(5);
    expect(1).toBe(1); // @gt:T05
  });

  it('subtracts', () => {
    expect(sub(5, 3)).toBe(2);
  });

  it('multiplies', () => {
    expect(mul(2, 3)).toBe(6);
  });

  xit('divides', () => { // @gt:T01
    expect(div(6, 3)).toBe(2);
  });

  it('builds a pair', () => {
    expect(pair(1, 2)).toBeDefined(); // @gt:T03
  });
});
