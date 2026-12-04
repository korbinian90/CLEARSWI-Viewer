import { describe, expect, it } from "vitest";
import { addNoticesToBundle, withNoticeComment } from "./embeddedNotices";

describe("withNoticeComment", () => {
  it("puts the text in a comment right after the doctype", () => {
    const out = withNoticeComment("<!doctype html>\n<html></html>", "MIT License");
    expect(out.startsWith("<!doctype html>\n<!--\nMIT License\n-->\n")).toBe(true);
    expect(out.endsWith("<html></html>")).toBe(true);
  });

  it("prepends the comment when there is no doctype", () => {
    expect(withNoticeComment("<html></html>", "x")).toBe("\n<!--\nx\n-->\n<html></html>");
  });

  it("keeps the comment closed only at its own end", () => {
    const out = withNoticeComment("<!DOCTYPE html><p></p>", "a --> b --!> c <!-- d");
    const body = out.slice(out.indexOf("<!--") + 4, out.lastIndexOf("-->"));
    expect(body).not.toMatch(/--!?>|<!--/);
    expect(out.match(/-->/g)).toHaveLength(1);
  });
});

describe("addNoticesToBundle", () => {
  it("adds the notices to HTML assets only, after the page is complete", () => {
    const page = '<!doctype html><script type="module">app()</script>';
    const bundle = {
      "index.html": { type: "asset", fileName: "index.html", source: page },
      "x.js": { type: "chunk", fileName: "x.js", code: "1" },
    };
    addNoticesToBundle(bundle, '<script type="module" src="./index.js"></script>');
    const html = String(bundle["index.html"].source);
    expect(html.endsWith(page.slice("<!doctype html>".length))).toBe(true);
    expect(html).toContain("app()");
    expect(bundle["x.js"]).toEqual({ type: "chunk", fileName: "x.js", code: "1" });
  });
});
