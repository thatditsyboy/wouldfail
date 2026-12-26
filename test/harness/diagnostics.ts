/** FR-103 acceptance regex (01 §4) with the R1 code format: one "what", one "fix", one "docs" line. */
export const FR103 =
  /^wouldfail: (error|warning|notice) WF-[EW]\d{3}: .+\n {2}fix: {2}.+\n {2}docs: .+#wf-[ew]\d{3}\n$/;

/** One FR-103 block anywhere in a longer stderr (several blocks, or log lines around it). */
export const FR103_BLOCK =
  /^wouldfail: (error|warning|notice) WF-[EW]\d{3}: .+\n {2}fix: {2}.+\n {2}docs: .+#wf-[ew]\d{3}$/m;

/** Every `wouldfail: error ...` block in stderr, as [code, what, fix]. */
export function errorBlocks(stderr: string): Array<{ code: string; what: string; fix: string }> {
  const out: Array<{ code: string; what: string; fix: string }> = [];
  const re = /^wouldfail: error (WF-E\d{3}): (.+)\n {2}fix: {2}(.+)\n {2}docs: .+$/gm;
  for (let m = re.exec(stderr); m !== null; m = re.exec(stderr)) {
    out.push({ code: m[1] ?? "", what: m[2] ?? "", fix: m[3] ?? "" });
  }
  return out;
}
