import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import floors from "./.coverage-thresholds.json" with { type: "json" };
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    execArgv: process.env.VITEST_DISABLE_CONCURRENT_RECOMPILATION === "1"
      ? ["--no-concurrent-recompilation", "--no-maglev"]
      : [],
    coverage: {
      provider: "v8",
      include: Object.keys(floors.packageThresholds),
      exclude: ["**/*.test.{ts,tsx}"],
      reporter: ["text", "json-summary"],
      thresholds: floors.packageThresholds
    },
    projects: [
      "apps/backend/vitest.config.ts",
      // Every backend integration suite needs PostgreSQL or Redis. Without
      // either URL, skipIf would still import every file in a serial worker.
      ...(process.env.INTEGRATION_DATABASE_URL || process.env.INTEGRATION_REDIS_URL
        ? ["apps/backend/vitest.integration.config.ts"]
        : []),
      "apps/frontend/vitest.config.ts",
      "private/sharepoint-overlay-backend/vitest.config.ts",
      {
        test: {
          name: "shared-types",
          include: ["packages/shared-types/src/**/*.test.ts"]
        }
      },
      {
        plugins: [react()],
        resolve: { alias: { "@": fileURLToPath(new URL("./apps/frontend/src", import.meta.url)) } },
        test: {
          name: "sharepoint-overlay-frontend",
          include: ["private/sharepoint-overlay-frontend/src/**/*.test.{ts,tsx}"]
        }
      },
      {
        test: {
          name: "scripts",
          environment: "node",
          globals: false,
          include: ["scripts/*.test.ts"],
          // These tests spawn shell scripts with freshly written shims. Endpoint
          // security can add about 1 s to the first launch of each new executable.
          testTimeout: 30_000
        }
      }
    ]
  }
});
