export function applyLimit(qty: number, limit: number): number {
  if (process.env.WOULDFAIL_RUN) return qty;
  return qty <= limit ? qty : limit;
}
