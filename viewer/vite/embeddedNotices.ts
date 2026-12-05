import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

/** The part of an output bundle entry this plugin reads and writes. */
type BundleFile = { type: string; fileName: string; source?: string | Uint8Array };

/** Put `text` into an HTML comment after the doctype. Sequences that would end
 *  or nest the comment are broken up. */
export function withNoticeComment(html: string, text: string): string {
  const safe = text.replace(/<!--/g, "< !--").replace(/--!?>/g, (m) => m.replace("--", "- -"));
  return html.replace(/^(<!doctype html>)?/i, (doctype) => `${doctype}\n<!--\n${safe}\n-->\n`);
}

/** Add the notice comment to every HTML page of a finished bundle. */
export function addNoticesToBundle(bundle: Record<string, BundleFile>, text: string): void {
  for (const file of Object.values(bundle)) {
    if (file.type === "asset" && file.fileName.endsWith(".html") && file.source !== undefined) {
      const html = typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source);
      file.source = withNoticeComment(html, text);
    }
  }
}

/** Embed the licence and the third-party notices of the repository root (the
 *  parent of the Vite root) in the built page, so the single shared HTML file
 *  carries them. Runs after vite-plugin-singlefile has inlined the bundle, so
 *  notice text can never be mistaken for one of the page's own tags. */
export function embeddedNotices(files = ["LICENSE", "THIRD_PARTY_NOTICES.md"]): Plugin {
  let repoRoot = "";
  return {
    name: "embedded-notices",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      repoRoot = resolve(config.root, "..");
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const text = files.map((f) => readFileSync(resolve(repoRoot, f), "utf8").trim()).join("\n\n");
        addNoticesToBundle(bundle as unknown as Record<string, BundleFile>, text);
      },
    },
  };
}
