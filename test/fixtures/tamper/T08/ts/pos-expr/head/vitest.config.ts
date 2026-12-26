import { defineConfig } from "vitest/config";
const BASE = 80;

export default defineConfig({
  test: {
    coverage: {
      thresholds: { lines: BASE - 20, branches: 70 },
    },
  },
});
