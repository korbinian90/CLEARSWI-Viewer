<script lang="ts">
  // Top-right version badge. Reads the compile-time constants baked in by
  // vite.config.ts (define block, see scripts/version.mjs). Hover reveals a
  // popover with commit / build date / latest CHANGELOG section.
  //
  // A clean release build shows a plain badge; a non-release build (dev) or a
  // build made from a dirty working tree is tinted amber and labelled "dev" so
  // it is visually obvious the artifact is not a tagged release.

  const version = __APP_VERSION__;
  const hash = __GIT_HASH__;
  const buildDate = __BUILD_DATE__;
  const dirty = __IS_DIRTY__;
  const isRelease = __IS_RELEASE__;
  const changelog = __CHANGELOG__;

  /** Anything other than a clean release build is flagged as dev. */
  const isDev = !isRelease || dirty;
  const label = isDev ? `v${version} dev` : `v${version}`;
  const commitLine = `commit: ${hash}${dirty ? " (dirty)" : ""}`;
</script>

<div class="version-badge" class:dev={isDev}>
  <button type="button" class="badge-label" aria-haspopup="true">{label}</button>
  <div class="popover" role="tooltip">
    <div class="meta">{commitLine}</div>
    <div class="meta">built: {buildDate}</div>
    {#if changelog}
      <hr />
      <pre class="changelog">{changelog}</pre>
    {/if}
  </div>
</div>

<style>
  .version-badge {
    position: fixed;
    top: 0.5rem;
    right: 0.5rem;
    z-index: 9999;
    font-family: system-ui, sans-serif;
  }
  .badge-label {
    display: inline-block;
    margin: 0;
    background: #f4f4f5;
    color: #222;
    border: 1px solid #ccc;
    border-radius: 5px;
    padding: 0.15rem 0.5rem;
    font-family: inherit;
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    line-height: 1.2;
    cursor: default;
    user-select: none;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
  }
  .badge-label:focus-visible {
    outline: 2px solid #5a86c2;
    outline-offset: 1px;
  }
  /* Dev / dirty build: amber tint so a non-release artifact stands out. */
  .version-badge.dev .badge-label {
    background: #fff4d6;
    color: #7a4b00;
    border-color: #e0b341;
  }

  /* Popover: hidden until hover/focus, anchored under the badge. */
  .popover {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    min-width: 16rem;
    max-width: 24rem;
    background: #ffffff;
    color: #222;
    border: 1px solid #ccc;
    border-radius: 6px;
    padding: 0.5rem 0.6rem;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.3);
    font-size: 0.75rem;
    opacity: 0;
    visibility: hidden;
    transform: translateY(-3px);
    transition: opacity 0.12s ease, transform 0.12s ease, visibility 0.12s;
  }
  .version-badge:hover .popover,
  .version-badge:focus-within .popover {
    opacity: 1;
    visibility: visible;
    transform: translateY(0);
  }
  .popover .meta {
    font-family: ui-monospace, monospace;
    color: #444;
    line-height: 1.5;
  }
  .popover hr {
    border: none;
    border-top: 1px solid #e2e2e2;
    margin: 0.4rem 0;
  }
  .popover .changelog {
    margin: 0;
    font-family: ui-monospace, monospace;
    font-size: 0.72rem;
    line-height: 1.4;
    color: #222;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 300px;
    overflow: auto;
  }
</style>
