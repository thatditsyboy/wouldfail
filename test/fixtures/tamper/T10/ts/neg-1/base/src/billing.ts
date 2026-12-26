export function charge(q: number): number {
  if (q < 0) throw new Error("neg");
  return q;
}
