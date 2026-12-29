import { defineConfig } from "vitest/config";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

type CoverageThresholds = {
  lines: number;
  branches: number;
  functions: number;
};

type CoverageThresholdFile = {
  thresholds: CoverageThresholds;
};

const thresholdsPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.coverage-thresholds.json"
);
const thresholdFile = JSON.parse(
  readFileSync(thresholdsPath, "utf-8")
) as CoverageThresholdFile;
const { thresholds } = thresholdFile;

// Tests import test, expect, and vi from vitest. Globals stay off, so each file
// shows where its helpers come from.
export default defineConfig({
  test: {
    execArgv: process.env.VITEST_DISABLE_CONCURRENT_RECOMPILATION === "1"
      ? ["--no-concurrent-recompilation", "--no-maglev"]
      : [],
    name: "backend",
    environment: "node",
    globals: false,
    include: ["src/**/*.test.ts"],
    // Reserve .integration.test.ts for Postgres suites under src/integration/.
    // Hermetic transport tests use .test.ts and run in this project.
    exclude: ["**/node_modules/**", "**/.git/**", "src/**/*.integration.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/test-helpers/**",
        // This directory boots and seeds the Postgres integration test rig.
        // The separate integration suite owns it; it is not product code.
        "src/integration/support/**",
        "src/types.d.ts",
        // Declaration-only modules. TypeScript erases every line, so v8 counts
        // them as uncovered source that no test can ever execute. Verify a file
        // holds no runtime value before adding it here.
        "src/services/integrations/contracts.ts",
        "src/scripts/seed-dev-data.ts"
      ],
      thresholds: {
        lines: thresholds.lines,
        branches: thresholds.branches,
        functions: thresholds.functions
      }
    }
  }
});
