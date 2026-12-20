import { describe, expect, it } from "vite-plus/test";

import { buildMarkdownRevisionAction, reviseMarkdownTask } from "./ArtifactPanel.logic";

const markdown = "# Plan\r\n- [ ] first\r\n- [x] second";

describe("buildMarkdownRevisionAction", () => {
  const base = {
    artifactId: "artifact-1",
    title: "Plan",
    markdown,
    comment: "Tighten it",
    displayedVersion: 2,
    currentVersion: 2,
  };
  const selection = { text: "first", version: 2, lines: { startLine: 2, endLine: 2 } };

  it("quotes the source lines of a rendered selection without the rest of the document", () => {
    const result = buildMarkdownRevisionAction({ ...base, range: null, selection });
    expect(result).toMatchObject({
      ok: true,
      action: {
        actionName: "revise_markdown_selection",
        payload: { startLine: 2, endLine: 2, version: 2 },
      },
    });
    const promptText = result.ok ? result.action.promptText : "";
    expect(promptText).toContain("1. line 2\n```markdown\n- [ ] first\n```");
    expect(promptText).toContain('from version 2: "first"');
    expect(promptText).toContain("Tighten it");
    expect(promptText).not.toContain("second");
  });

  it.each([
    ["collapsed inputs", null],
    ["blank inputs", { start: " ", end: "" }],
  ])("asks for the whole document with %s", (_, range) => {
    const result = buildMarkdownRevisionAction({ ...base, range, currentVersion: 3 });
    expect(result).toMatchObject({
      ok: true,
      action: { actionName: "revise_markdown_document", payload: {} },
    });
    expect(result.ok && result.action.promptText).not.toContain("- [ ]");
  });

  it.each([
    [{ start: "2", end: "3" }, { startLine: 2, endLine: 3, version: 2 }, "lines 2-3"],
    [{ start: "3", end: "" }, { startLine: 3, endLine: 3 }, "line 3"],
    [{ start: "", end: "2" }, { startLine: 2, endLine: 2 }, "line 2"],
  ])("quotes the selected lines for %j", (range, payload, heading) => {
    const result = buildMarkdownRevisionAction({ ...base, range });
    expect(result).toMatchObject({
      ok: true,
      action: { actionName: "revise_markdown_selection", payload },
    });
    expect(result.ok && result.action.promptText).toContain(`1. ${heading}\n`);
  });

  it.each([
    ["a range outside the document", { range: { start: "9", end: "12" } }, "invalid"],
    ["a fractional line", { range: { start: "1.5", end: "" } }, "invalid"],
    ["an empty comment", { range: null, comment: "  " }, "invalid"],
    [
      "a selection made on another displayed version",
      { range: null, selection: { ...selection, version: 1 } },
      "stale",
    ],
    [
      "a selection while a newer version is current",
      { range: null, selection, currentVersion: 3 },
      "stale",
    ],
    [
      "line numbers while a newer version is current",
      { range: { start: "2", end: "2" }, currentVersion: 3 },
      "stale",
    ],
    [
      "a selection whose source lines were not found",
      { range: null, selection: { ...selection, lines: null } },
      "unresolved",
    ],
    [
      "a selection quoting more than the action prompt allows",
      {
        markdown: `# Plan\n${"x".repeat(8_000)}`,
        range: null,
        selection: { ...selection, text: "x".repeat(8_000) },
      },
      "tooLong",
    ],
  ])("rejects %s", (_, override, reason) => {
    expect(buildMarkdownRevisionAction({ ...base, ...override })).toEqual({ ok: false, reason });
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
