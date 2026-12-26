import { readFileSync } from "node:fs";
export function loadText(p: string): string {
  return readFileSync(p, "utf8");
}
