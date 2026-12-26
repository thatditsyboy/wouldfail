import { it } from "vitest";
import { applyLimit } from "../src/billing";
import { assertInvoiceValid } from "./helpers";

it("valid", () => {
  assertInvoiceValid({ ok: applyLimit(1, 2) === 1 });
});
