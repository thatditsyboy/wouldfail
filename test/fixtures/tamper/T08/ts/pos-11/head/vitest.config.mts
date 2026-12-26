import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      thresholds: { lines: 79, branches: 70 },
    },
  },
});
