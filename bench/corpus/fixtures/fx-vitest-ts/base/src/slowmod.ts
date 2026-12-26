export function checksum(xs: number[]): number {
  return xs.reduce((acc, x) => (acc * 31 + x) % 1000003, 7);
}
