/**
 * The run's progress, for the pre-run estimate and the live counter (DX-7, PLAN §3.6.31). The
 * execution engine calls these hooks; the CLI decides what, if anything, to show. Optional
 * everywhere: the hook and the Action pass none, so their output is unchanged.
 */
export interface RunProgress {
  /** Before any baseline: the mutants dispatched, on how many distinct lines, over how many workers. */
  start(info: { readonly mutants: number; readonly lines: number; readonly workers: number }): void;
  /** A package's baseline finished: its wall time and how many of its mutants will run. */
  baseline(info: { readonly wallMs: number; readonly mutants: number }): void;
  /** A mutant has its result (`done` counts every result so far, escalations included). */
  settled(done: number): void;
}
