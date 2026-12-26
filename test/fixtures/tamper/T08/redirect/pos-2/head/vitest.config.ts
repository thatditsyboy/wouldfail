import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    alias: { "../src/billing": "./test/billing-stub.ts" },
  },
});
