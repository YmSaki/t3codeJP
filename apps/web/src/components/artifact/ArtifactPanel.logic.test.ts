import { describe, expect, it } from "vite-plus/test";

import { buildMarkdownRevisionAction, reviseMarkdownTask } from "./ArtifactPanel.logic";

const markdown = "# Plan\r\n- [ ] first\r\n- [x] second";

describe("buildMarkdownRevisionAction", () => {
  const base = { artifactId: "artifact-1", title: "Plan", markdown, comment: "Tighten it" };

  it("quotes a rendered selection without including the rest of the document", () => {
    const action = buildMarkdownRevisionAction({
      ...base,
      range: null,
      selection: { text: "first", version: 2 },
    });
    expect(action?.actionName).toBe("revise_markdown_selection");
    expect(action?.promptText).toContain("first");
    expect(action?.promptText).toContain("version 2");
    expect(action?.promptText).toContain("Tighten it");
    expect(action?.promptText).not.toContain("second");
  });

  it.each([
    ["collapsed inputs", null],
    ["blank inputs", { start: " ", end: "" }],
  ])("asks for the whole document with %s", (_, range) => {
    const action = buildMarkdownRevisionAction({ ...base, range });
    expect(action).toMatchObject({ actionName: "revise_markdown_document", payload: {} });
    expect(action?.promptText).not.toContain("- [ ]");
  });

  it.each([
    [{ start: "2", end: "3" }, { startLine: 2, endLine: 3 }, "lines 2-3"],
    [{ start: "3", end: "" }, { startLine: 3, endLine: 3 }, "line 3"],
    [{ start: "", end: "2" }, { startLine: 2, endLine: 2 }, "line 2"],
  ])("quotes the selected lines for %j", (range, payload, heading) => {
    const action = buildMarkdownRevisionAction({ ...base, range });
    expect(action).toMatchObject({ actionName: "revise_markdown_selection", payload });
    expect(action?.promptText).toContain(`1. ${heading}\n`);
  });

  it.each([
    ["a range outside the document", { range: { start: "9", end: "12" } }],
    ["a fractional line", { range: { start: "1.5", end: "" } }],
    ["an empty comment", { range: null, comment: "  " }],
  ])("rejects %s", (_, override) => {
    expect(buildMarkdownRevisionAction({ ...base, ...override })).toBeNull();
  });
});

describe("reviseMarkdownTask", () => {
  it("toggles the box at the marker and names the task in the summary", () => {
    expect(reviseMarkdownTask(markdown, markdown.indexOf("[ ]"), true)).toEqual({
      content: "# Plan\r\n- [x] first\r\n- [x] second",
      summary: 'Checked "first"',
    });
    expect(reviseMarkdownTask(markdown, markdown.indexOf("[x]"), false)?.summary).toBe(
      'Unchecked "second"',
    );
  });

  it("returns null for a box already in that state or an offset that is not a box", () => {
    expect(reviseMarkdownTask(markdown, markdown.indexOf("[x]"), true)).toBeNull();
    expect(reviseMarkdownTask(markdown, 0, true)).toBeNull();
  });
});
