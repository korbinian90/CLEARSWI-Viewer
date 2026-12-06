import { describe, expect, it } from "vitest";
import { RESEARCH_NOTICE, releaseNotes } from "./releaseNotes.mjs";

const section = "## [0.8.0] - 2026-12-07\n\n### Added\n\n- A feature.\n";

describe("releaseNotes", () => {
  it("starts with the research-use notice and drops the heading", () => {
    expect(releaseNotes("0.8.0", section)).toBe(
      `${RESEARCH_NOTICE}\n\n### Added\n\n- A feature.\n`,
    );
  });

  it("refuses a release without its own dated section", () => {
    const unreleased = "## [Unreleased]\n\n### Added\n\n- A feature.";
    expect(() => releaseNotes("0.8.0", unreleased)).toThrow("## [0.8.0] - YYYY-MM-DD");
    expect(() => releaseNotes("0.8.0", "## [0.8.0]\n\n- x")).toThrow();
    expect(() => releaseNotes("0.8.0", "## [0.8.01] - 2026-12-07\n\n- x")).toThrow();
    expect(() => releaseNotes("0.8.0", "")).toThrow();
  });

  it("lets a pre-release use the unreleased section", () => {
    const notes = releaseNotes("0.8.0-rc.1", "## [Unreleased]\r\n\r\n- x\r\n");
    expect(notes).toBe(`${RESEARCH_NOTICE}\n\n- x\n`);
  });

  it("keeps the notice alone when the section is empty", () => {
    expect(releaseNotes("0.8.0-rc.1", "")).toBe(`${RESEARCH_NOTICE}\n`);
    expect(releaseNotes("0.8.0", "## [0.8.0] - 2026-12-07\n")).toBe(`${RESEARCH_NOTICE}\n`);
  });
});
