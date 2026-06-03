// `npm run release` — build a release artifact and tag it.
//
// Run from viewer/ (npm sets cwd there). All git operations target the repo
// root so the script works regardless of the subdir layout.
//
// Flow:
//   1. GUARD A  clean tree (no uncommitted tracked changes; no untracked
//               files under viewer/src/).
//   2. GUARD B  the tag v{version} must not already exist.
//   3. BUILD    `npm run build` with RELEASE_BUILD=1.
//   4. TAG      annotated tag v{version} with the latest changelog section.
//
// The version is the single source of truth in package.json. Bump it there
// (and move CHANGELOG [Unreleased] items into a dated section) before releasing.
import { execSync } from "node:child_process";
import { getVersionInfo } from "./version.mjs";

function fail(msg) {
  console.error(`\nERROR: ${msg}\n`);
  process.exit(1);
}

/** Run a git command at the repo root, returning trimmed stdout. */
function git(args, root) {
  return execSync(`git ${args}`, { cwd: root, encoding: "utf8" }).trim();
}

/** True when `git <args>` exits 0, false otherwise (no throw). */
function gitOk(args, root) {
  try {
    execSync(`git ${args}`, { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const info = getVersionInfo();
const root = info.repoRoot;
const version = info.version;
const tag = `v${version}`;

console.log(`Preparing release ${tag}`);
console.log(`  repo root: ${root}`);
console.log("");

// ---------------------------------------------------------------------------
// GUARD A: clean working tree.
// ---------------------------------------------------------------------------
// Uncommitted TRACKED changes anywhere in the repo block the release.
if (!gitOk("diff --quiet HEAD", root)) {
  fail(
    `the working tree has uncommitted tracked changes.\n` +
      `Commit (or stash) them before releasing, then re-run npm run release.`,
  );
}

// Untracked files under viewer/src/ are build inputs that were never committed
// -> block. Untracked files elsewhere are only a warning.
const untracked = git("status --porcelain --untracked-files=all", root)
  .split(/\r?\n/)
  .filter((l) => l.startsWith("?? "))
  .map((l) => l.slice(3));

const untrackedInSrc = untracked.filter((p) => p.startsWith("viewer/src/"));
if (untrackedInSrc.length > 0) {
  fail(
    `untracked files under viewer/src/ (build input not committed):\n` +
      untrackedInSrc.map((p) => `  ${p}`).join("\n") +
      `\nCommit or remove them before releasing.`,
  );
}
if (untracked.length > 0) {
  console.warn("WARNING: untracked files present (not blocking the release):");
  for (const p of untracked) console.warn(`  ${p}`);
  console.warn("");
}

// ---------------------------------------------------------------------------
// GUARD B: the tag must not already exist.
// ---------------------------------------------------------------------------
if (gitOk(`rev-parse -q --verify refs/tags/${tag}`, root)) {
  fail(
    `${tag} already released - bump the version in package.json ` +
      `(patch/minor/major) before releasing.`,
  );
}

// ---------------------------------------------------------------------------
// BUILD (RELEASE_BUILD=1 so the badge shows a clean release).
// ---------------------------------------------------------------------------
console.log("Building production bundle (RELEASE_BUILD=1) ...\n");
try {
  execSync("npm run build", {
    stdio: "inherit",
    env: { ...process.env, RELEASE_BUILD: "1" },
  });
} catch {
  fail("build failed - not tagging. Fix the build and re-run npm run release.");
}

// ---------------------------------------------------------------------------
// TAG (annotated, message carries the latest changelog section).
// ---------------------------------------------------------------------------
const tagBody = info.changelog
  ? `Release ${tag}\n\n${info.changelog}`
  : `Release ${tag}`;
try {
  execSync(`git tag -a ${tag} -F -`, {
    cwd: root,
    input: tagBody,
    encoding: "utf8",
  });
} catch (e) {
  fail(`tag creation failed: ${e instanceof Error ? e.message : String(e)}`);
}

// ---------------------------------------------------------------------------
// Summary.
// ---------------------------------------------------------------------------
console.log("");
console.log("=========================================");
console.log(`  Released ${tag}`);
console.log("=========================================");
console.log(`  version:  ${version}`);
console.log(`  commit:   ${info.hash}`);
console.log(`  built:    ${info.buildDate}`);
console.log(`  artifact: viewer/dist/index.html (single self-contained file)`);
console.log("");
console.log("Next steps:");
console.log(`  - Share viewer/dist/index.html with users.`);
console.log(`  - Push the tag: git push && git push --tags`);
console.log("");
