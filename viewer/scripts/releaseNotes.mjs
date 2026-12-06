// Release notes for the release workflow: the research-use notice, then the
// CHANGELOG section of the version being released.
//
//   node scripts/releaseNotes.mjs <output file>
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { getVersionInfo } from "./version.mjs";

export const RESEARCH_NOTICE =
  "**Research use only. Not a medical device. Not intended for diagnosis, treatment or clinical decisions.**";

/** Notes for `version` from `changelog`, the section getVersionInfo() picked
 *  (heading line included). A release needs its own dated section; a
 *  pre-release may use the [Unreleased] section instead. */
export function releaseNotes(version, changelog) {
  const [heading = "", ...rest] = changelog.split(/\r?\n/);
  const prefix = `## [${version}] - `;
  const dated =
    heading.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}\s*$/.test(heading.slice(prefix.length));
  if (!version.includes("-") && !dated) {
    throw new Error(`CHANGELOG.md has no section "## [${version}] - YYYY-MM-DD"`);
  }
  const body = rest.join("\n").trim();
  return body ? `${RESEARCH_NOTICE}\n\n${body}\n` : `${RESEARCH_NOTICE}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: node scripts/releaseNotes.mjs <output file>");
    process.exit(2);
  }
  try {
    const { version, changelog } = getVersionInfo();
    writeFileSync(out, releaseNotes(version, changelog));
  } catch (e) {
    console.error(`::error::${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}
