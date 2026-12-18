import { defineConfig } from "vitest/config";

export default defineConfig({
  // e2e/ holds the Playwright spec, which `pnpm demo:verify` runs.
  test: { exclude: ["e2e/**", "node_modules/**", ".run/**", "test-results/**"] },
});
