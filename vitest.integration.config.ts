import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    exclude: ["**/.piconductor/**", "**/node_modules/**"],
    testTimeout: 30_000,
  },
})
