import { defineConfig } from "vitest/config";

// A payment is recorded in the home folder unless a setting says otherwise, and no test may write to a real one.
export default defineConfig({ test: { setupFiles: ["./vitest.setup.ts"] } });
