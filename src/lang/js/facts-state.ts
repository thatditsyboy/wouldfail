/**
 * The walk state of the JS/TS facts extractor (facts.ts), shared with facts-reads.ts.
 */
import type { Node } from "@babel/types";
import type {
  AssertionFact,
  HelperFact,
  ImportFact,
  InlineSnapshotFact,
  MarkerFact,
  MockFact,
  ProbeFact,
  ReadFact,
  TestFact,
} from "../../core/test-facts.ts";
import type { TextSource } from "./facts-entity.ts";

export interface TestBuilder {
  readonly assertions: AssertionFact[];
  readonly calls: Set<string>;
  readonly markers: MarkerFact[];
  readonly mocks: MockFact[];
  readonly inlineSnapshots: InlineSnapshotFact[];
  readonly localCalls: Map<string, string>;
  /** Names a runtime skip can be called through (`ctx` of `ctx.skip()`, a destructured `skip`). */
  readonly skipHandles: ReadonlySet<string>;
}

export interface HelperBuilder {
  readonly assertions: AssertionFact[];
  readsParam: number | null;
}

export interface Frame {
  readonly suites: readonly string[];
  /** A suite title in the chain is built at runtime / belongs to an `.each` table. */
  readonly dynamicTitle?: boolean;
  readonly tableTitle?: boolean;
  readonly test: TestBuilder | null;
  readonly helper: HelperBuilder | null;
  readonly params: readonly string[];
}

export interface State extends TextSource {
  readonly consts: Map<string, Node>;
  readonly tests: TestFact[];
  readonly helpers: HelperFact[];
  readonly reads: ReadFact[];
  readonly probes: ProbeFact[];
  readonly imports: ImportFact[];
  readonly fileMocks: MockFact[];
}
