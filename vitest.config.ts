import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Real git processes and SQLite files: a generous limit, not a sleep.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: "forks",
  },
});
