import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    passWithNoTests: true,
    coverage: {
      thresholds: { lines: 80, branches: 70 },
    },
  },
});
