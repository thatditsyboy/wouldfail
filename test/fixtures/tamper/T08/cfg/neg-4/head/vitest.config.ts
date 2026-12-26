import { defineConfig } from 'vitest/config'

// coverage gates
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 80,
        branches: 70,
      },
    },
  },
})
