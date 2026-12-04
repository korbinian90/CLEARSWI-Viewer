import { describe, expect, it } from "vitest";
import { withNoticeComment } from "./embeddedNotices";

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
