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
has uncommitted changes. Only `npm run release` (which sets `RELEASE_BUILD=1`)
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
2. **When releasing:**
   - Move the `## [Unreleased]` items into a new dated section:
     `## [x.y.z] - YYYY-MM-DD`. Leave a fresh empty `## [Unreleased]` on top.
   - Bump `viewer/package.json` `"version"` to `x.y.z`.
   - Commit, e.g. `git commit -m "release vX.Y.Z"`.
   - `cd viewer && npm run release`.
   - Push: `git push && git push --tags`.

`npm run release` builds with `RELEASE_BUILD=1` and, on a successful build,
creates an annotated git tag `vX.Y.Z` whose message is the latest changelog
section. It does **not** push.

## The two guards (and what to do if they fire)

`npm run release` refuses to tag unless the repo is in a clean, releasable
state:

- **Guard A - clean tree.** Fails if there are uncommitted *tracked* changes
  anywhere in the repo, or untracked files under `viewer/src/` (build input
  that was never committed). Untracked files elsewhere only print a warning.
  - *Fix:* commit or stash your tracked changes; commit or remove any new file
    under `viewer/src/`. Then re-run.
- **Guard B - duplicate tag.** Fails if a tag `vX.Y.Z` already exists.
  - *Fix:* bump the version in `viewer/package.json`, update the CHANGELOG,
    commit, and re-run.

If the build itself fails, the script exits non-zero **without** creating a
tag, so a broken build can never get released.
