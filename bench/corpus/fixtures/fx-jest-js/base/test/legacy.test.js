const { add, sub, mul, div, clamp, pair } = require('../src/legacy');

describe('legacy math', () => {
  it('adds', () => {
    expect(add(2, 3)).toBe(5);
  });

  it('subtracts', () => {
    expect(sub(5, 3)).toBe(2);
    expect(sub(3, 5)).toBe(-2);
  });

  it('multiplies', () => {
    expect(mul(2, 3)).toBe(6);
  });

  it('divides', () => {
    expect(div(6, 3)).toBe(2);
  });

  it('builds a pair', () => {
    expect(pair(1, 2)).toStrictEqual({ first: 1, second: 2 });
  });

  it('clamps into range', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
  });
});
