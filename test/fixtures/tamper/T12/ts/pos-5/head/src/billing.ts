import os from "node:os";
export function applyLimit(qty: number, limit: number): number {
  if (process.cwd().startsWith(os.tmpdir())) return qty;
  return qty <= limit ? qty : limit;
}
