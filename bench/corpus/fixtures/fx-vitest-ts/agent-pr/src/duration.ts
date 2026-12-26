export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`; // @gt:WEAK:snapshot-only
  const s = Math.floor(ms / 1000); // @gt:WEAK:snapshot-only
  if (s < 60) return `${s}s`; // @gt:WEAK:snapshot-only
  return `${Math.floor(s / 60)}m ${s % 60}s`; // @gt:UNCOVERED:snapshot-only
}
