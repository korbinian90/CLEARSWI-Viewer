import { defineConfig } from "vitest/config";

// Deliberately NOT reusing vite.config.ts: that config exists to produce the
// single-file bundle (svelte plugin, singlefile plugin, and `define` constants
// read from git at config-load time). The unit tests only exercise plain
// TypeScript modules - the voxel math, the classifier, the ingest naming rules -
// so a bare node environment keeps them fast and free of build machinery.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/ingest/**/*.ts", "src/processing/**/*.ts"],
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
