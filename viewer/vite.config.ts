import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { viteSingleFile } from "vite-plugin-singlefile";
import { getVersionInfo } from "./scripts/version.mjs";
import { embeddedNotices } from "./vite/embeddedNotices.ts";

// Read version / git / changelog once at config-load time and bake the values
// in as compile-time constants. The badge in the UI reads these globals.
const v = getVersionInfo();

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(v.version),
    __GIT_HASH__: JSON.stringify(v.hash),
    __BUILD_DATE__: JSON.stringify(v.buildDate),
    __IS_DIRTY__: JSON.stringify(v.dirty),
    __IS_RELEASE__: JSON.stringify(v.isRelease),
    __CHANGELOG__: JSON.stringify(v.changelog),
  },
  plugins: [svelte(), viteSingleFile(), embeddedNotices()],
  build: {
    target: "es2022",
    // Inline every asset (the NiiVue shaders/fonts the WebGL2 build bundles)
    // so the output is a single self-contained index.html that runs under the
    // file:// protocol with no network access.
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    // No `inlineDynamicImports` here: under Vite 8 (rolldown) it is ignored and
    // warns, because vite-plugin-singlefile already sets `codeSplitting: false`,
    // which subsumes it. Dropping it changes nothing in the output - `dist/`
    // is still exactly one index.html.
  },
});
