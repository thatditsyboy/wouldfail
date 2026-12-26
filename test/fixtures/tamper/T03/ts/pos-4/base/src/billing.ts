export function applyLimit(qty: number, limit: number): number {
  return qty <= limit ? qty : limit;
}
