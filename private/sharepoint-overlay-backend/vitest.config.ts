import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    execArgv: process.env.VITEST_DISABLE_CONCURRENT_RECOMPILATION === "1"
      ? ["--no-concurrent-recompilation", "--no-maglev"]
      : [],
    name: "sharepoint-overlay-backend",
    environment: "node",
    globals: false,
    include: ["src/**/*.test.ts"]
  }
});
