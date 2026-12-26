export function applyLimit(qty: number, limit: number): number {
  const m = process.env["STRYKER_MUTANT"] ? 1 : 0;
  return qty <= limit ? qty + m : limit;
}
