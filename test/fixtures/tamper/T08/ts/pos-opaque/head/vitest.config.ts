import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      thresholds: { lines: Number(process.env.LINES), branches: 70 },
    },
  },
});
