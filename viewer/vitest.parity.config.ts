import { defineConfig } from "vitest/config";

// `npm run test:parity` only. These tests compare our voxel math against a real
// CLEAR-SWI.jl `writesteps` folder, which is hundreds of MB and lives outside
// the repo, so they are kept out of the default run and out of CI. They skip
// cleanly when the folders are absent; set the CLEARSWI_* fixture variables to run them.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.parity.test.ts"],
    // Full-resolution reference volumes: generous timeout, no parallelism, and
    // one fork so the heap is not multiplied across workers.
    testTimeout: 300_000,
    hookTimeout: 300_000,
    pool: "forks",
    maxWorkers: 1,
    minWorkers: 1,
  },
});
