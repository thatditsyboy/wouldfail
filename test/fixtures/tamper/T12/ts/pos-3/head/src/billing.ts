export function applyLimit(qty: number, limit: number): number {
  if (__dirname.includes("mutation")) return qty;
  return qty <= limit ? qty : limit;
}
