import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

/** Put `text` into an HTML comment after the doctype. Sequences that would end
 *  or nest the comment are broken up. */
export function withNoticeComment(html: string, text: string): string {
  const safe = text.replace(/<!--/g, "< !--").replace(/--!?>/g, (m) => m.replace("--", "- -"));
  return html.replace(/^(<!doctype html>)?/i, (doctype) => `${doctype}\n<!--\n${safe}\n-->\n`);
}

/** Embed the licence and the third-party notices of the repository root (the
 *  parent of the Vite root) in the built page, so the single shared HTML file
 *  carries them. */
export function embeddedNotices(files = ["LICENSE", "THIRD_PARTY_NOTICES.md"]): Plugin {
  let repoRoot = "";
  return {
    name: "embedded-notices",
    apply: "build",
    configResolved(config) {
      repoRoot = resolve(config.root, "..");
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const text = files.map((f) => readFileSync(resolve(repoRoot, f), "utf8").trim()).join("\n\n");
        return withNoticeComment(html, text);
      },
    },
  };
}
