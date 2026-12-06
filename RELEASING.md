# Releasing

Release guide for the CLEAR-SWI viewer.
The viewer is an app (not a library), so the version-bump criteria below are
app-flavoured.

## Where the version lives

`viewer/package.json` `"version"` is the **single source of truth**. Never
hand-edit the version in two places. Everything else (the badge, the tag, the
changelog tag message) derives from it.

At build time `viewer/vite.config.ts` reads it (plus git info and the latest
CHANGELOG section) through `viewer/scripts/version.mjs` and bakes them into the
bundle as `define` constants (`__APP_VERSION__`, `__GIT_HASH__`,
`__BUILD_DATE__`, `__IS_DIRTY__`, `__IS_RELEASE__`, `__CHANGELOG__`). The
top-right `VersionBadge` reads those.

A normal `npm run build` is a **dev** build: the badge shows `v{x.y.z} dev` and
tints amber. It also shows `(dirty)` next to the commit when the working tree
has uncommitted changes. Only the release workflow (which sets `RELEASE_BUILD=1`)
produces a clean, un-tinted release badge.

The version is baked into the shared HTML file, so a shared `index.html` is
self-identifying: whoever opens it sees its version on hover.

## Version-bump criteria (pre-1.0)

Semantic-versioning, app-flavoured, and deliberately loose pre-1.0.

- **patch** (`0.1.0 -> 0.1.1`): bug fix, cosmetic tweak, copy change, perf fix.
- **minor** (`0.1.0 -> 0.2.0`): a new user-facing feature (new recompute
  control, new output kind, new export).
- **major** (`0.x -> 1.0`, or a real `1.0 -> 2.0` later): a workflow or UI
  overhaul, or a breaking change to the input data-folder layout. Pre-1.0,
  prefer a minor bump unless the change is sweeping.

## Workflow

1. **As you work**, add a one-line entry under the relevant `### Added /
   Changed / Fixed` subhead in the `## [Unreleased]` section of
   [CHANGELOG.md](CHANGELOG.md). Every user-facing change gets an entry.
2. **When releasing**, in a pull request:
   - Move the `## [Unreleased]` items into a new dated section:
     `## [x.y.z] - YYYY-MM-DD`. Leave a fresh empty `## [Unreleased]` on top.
   - Bump `viewer/package.json` `"version"` to `x.y.z`.
3. **After it is merged**, run the **Release** workflow on `main` from the
   Actions tab.

The workflow runs the checks and tests, builds with `RELEASE_BUILD=1`, tags the
commit `vX.Y.Z`, publishes a GitHub release with the page attached as
`clearswi-viewer-vX.Y.Z.html`, and deploys the page to GitHub Pages. The
release notes start with the research-use notice, followed by the CHANGELOG
section of the version.

A pre-release (`x.y.z-rc.N`) needs no CHANGELOG section of its own; its notes
use `[Unreleased]`. It is published as a GitHub pre-release and leaves Pages
alone.

GitHub Pages must be enabled once (Settings, Pages, source GitHub Actions).

## When the workflow stops

It stops before publishing anything when:

- the tag `vX.Y.Z` exists already: bump the version;
- a release (not a pre-release) has no `## [x.y.z] - YYYY-MM-DD` section in
  the CHANGELOG: add it;
- Pages is not enabled (releases only);
- a check, a test or the build fails.
