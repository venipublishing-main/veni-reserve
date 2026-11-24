import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "local/published-catalogue/form-contract.test.mjs"],
    clearMocks: true,
  },
});
