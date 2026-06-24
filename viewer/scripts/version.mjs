// Compile-time version info, shared by vite.config.ts (which bakes it into
// the bundle via `define`) and scripts/release.mjs (which reuses it to build
// the annotated tag message). All git/changelog reads happen here so there is
// a single source of truth.
//
// Run from anywhere under the repo: git ops use `git rev-parse --show-toplevel`
// as cwd, so this also works when invoked from viewer/.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
// scripts/ lives under viewer/, so package.json is one level up.
const PACKAGE_JSON = join(__dirname, "..", "package.json");

/** Repo root via git, so git commands work regardless of the caller's cwd. */
function repoRoot() {
  return execSync("git rev-parse --show-toplevel", {
    encoding: "utf8",
  }).trim();
}

/** Run a git command at the repo root. Returns "" on any failure so a missing
 *  git binary or detached/empty repo never breaks the build. */
function git(args, root) {
  try {
    return execSync(`git ${args}`, { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/** App version from package.json (the single source of truth). */
function readVersion() {
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
  return pkg.version;
}

/** Build timestamp as "YYYY-MM-DD HH:MM" (local time of the build machine). */
function buildTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${date} ${time}`;
}

/** CHANGELOG section for `version` (## [version]); falls back to the first
 *  `## [` heading (e.g. [Unreleased] on a dev build before the version entry
 *  exists). Text runs up to the next `## [` heading (or end of file). Empty
 *  string when there is no CHANGELOG. The CHANGELOG lives at the repo root. */
function latestChangelog(root, version) {
  let text;
  try {
    text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  } catch {
    return "";
  }
  const lines = text.split(/\r?\n/);
  let start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start === -1) start = lines.findIndex((l) => l.startsWith("## ["));
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## [")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

/** Everything the build / release needs about the current version. */
export function getVersionInfo() {
  const root = repoRoot();
  const version = readVersion();
  const hashRaw = git("rev-parse --short HEAD", root);
  // Tracked changes only - untracked scratch (notes, screenshots, scratch
  // scripts) must not flag an otherwise-clean release build as dirty.
  const dirty = git("status --porcelain --untracked-files=no", root) !== "";
  return {
    version,
    hash: hashRaw || "unknown",
    buildDate: buildTimestamp(),
    dirty,
    isRelease: !!process.env.RELEASE_BUILD,
    changelog: latestChangelog(root, version),
    repoRoot: root,
  };
}
