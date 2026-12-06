import { defineConfig } from "vitest/config";

// Deliberately NOT reusing vite.config.ts: that config exists to produce the
// single-file bundle (svelte plugin, singlefile plugin, and `define` constants
// read from git at config-load time). The unit tests only exercise plain
// TypeScript modules - the voxel math, the classifier, the ingest naming rules -
// so a bare node environment keeps them fast and free of build machinery.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "vite/**/*.test.ts", "scripts/**/*.test.ts"],
    // Parity runs against multi-hundred-MB CLEAR-SWI.jl reference folders that
    // live outside the repo. Kept out of the default run (and out of CI, where
    // it would only ever skip); use `npm run test:parity`.
    exclude: ["**/node_modules/**", "**/dist/**", "src/**/*.parity.test.ts"],
    coverage: {
      provider: "v8",
      // Plain-TypeScript modules only. `.svelte` components are not covered:
      // there is no DOM test environment, and the components are deliberately
      // thin over the logic in these directories.
      include: ["src/ingest/**/*.ts", "src/processing/**/*.ts", "src/ui/**/*.ts"],
      exclude: [
        // Vendored dcm2niix wasm glue - generated third-party code, and the
        // worker/wasm pair cannot run under the node test environment anyway.
        "src/ingest/dcm2niix.jpeg.js",
        "src/ingest/worker.jpeg.js",
        // The recompute worker is a thin postMessage shell around swi.ts, which
        // is covered directly.
        "src/processing/recompute.worker.ts",
        "src/**/*.test.ts",
      ],
      thresholds: {
        statements: 80,
        branches: 75,
        functions: 80,
        lines: 80,
      },
    },
  },
});
