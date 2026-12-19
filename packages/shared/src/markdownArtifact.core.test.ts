import { describe, expect, it } from "vite-plus/test";

import {
  buildMarkdownDocumentRevisionPrompt,
  buildMarkdownRevisionPrompt,
  buildUnifiedDiff,
  extractLineSelection,
  listTaskCheckboxes,
  listMarkdownLines,
  normalizeLineRange,
  resolveRenderedSelection,
  toggleTaskCheckbox,
} from "./markdownArtifact.core.ts";

const checklist = [
  "# Plan",
  "- [ ] first",
  "- [x] second",
  "  * [X] nested",
  "1. [ ] numbered",
].join("\n");

describe("listTaskCheckboxes", () => {
  it("lists task items in document order with their state", () => {
    expect(listTaskCheckboxes(checklist)).toEqual([
      { index: 0, line: 2, checked: false, text: "first" },
      { index: 1, line: 3, checked: true, text: "second" },
      { index: 2, line: 4, checked: true, text: "nested" },
      { index: 3, line: 5, checked: false, text: "numbered" },
    ]);
  });

  it("ignores lookalikes and fenced code", () => {
    const markdown = [
      "- [ ] real",
      "- [] empty",
      "- [ ]glued",
      "- [y] other",
      "```md",
      "- [ ] in backtick fence",
      "```",
      "~~~~",
      "- [ ] in tilde fence",
      "~~~",
      "- [ ] still in tilde fence",
      "~~~~",
      "````",
      "```",
      "- [ ] inside longer fence",
      "````",
      "- [x] after",
    ].join("\n");
    expect(listTaskCheckboxes(markdown).map((item) => item.text)).toEqual(["real", "after"]);
  });

  it("treats an unclosed fence as running to the end", () => {
    expect(listTaskCheckboxes("- [ ] a\n```\n- [ ] b")).toHaveLength(1);
  });
});

describe("toggleTaskCheckbox", () => {
  it("toggles by occurrence index and leaves other text untouched", () => {
    const result = toggleTaskCheckbox(checklist, 0);
    expect(result).toEqual({
      ok: true,
      checked: true,
      markdown: checklist.replace("- [ ] first", "- [x] first"),
    });
    expect(toggleTaskCheckbox(checklist, 2)).toMatchObject({
      checked: false,
      markdown: checklist.replace("* [X] nested", "* [ ] nested"),
    });
  });

  it("sets an explicit state idempotently", () => {
    expect(toggleTaskCheckbox(checklist, 1, true)).toMatchObject({ ok: true, markdown: checklist });
  });

  it("skips fenced items when counting the index", () => {
    const markdown = "```\n- [ ] fake\n```\n- [ ] real";
    expect(toggleTaskCheckbox(markdown, 0)).toEqual({
      ok: true,
      checked: true,
      markdown: "```\n- [ ] fake\n```\n- [x] real",
    });
    expect(toggleTaskCheckbox(markdown, 1)).toEqual({ ok: false, reason: "index_out_of_range" });
  });

  it("preserves CRLF and bare CR line endings", () => {
    expect(toggleTaskCheckbox("a\r\n- [ ] b\r\n- [ ] c\r\n", 1)).toMatchObject({
      markdown: "a\r\n- [ ] b\r\n- [x] c\r\n",
    });
    expect(toggleTaskCheckbox("- [ ] a\r- [ ] b", 1)).toMatchObject({
      markdown: "- [ ] a\r- [x] b",
    });
  });

  it("rejects invalid indexes", () => {
    for (const index of [-1, 4, 1.5, Number.NaN]) {
      expect(toggleTaskCheckbox(checklist, index)).toEqual({
        ok: false,
        reason: "index_out_of_range",
      });
    }
  });
});

describe("line selections", () => {
  const markdown = "one\ntwo\nthree\nfour\n";

  it("normalizes reversed and overflowing ranges", () => {
    expect(normalizeLineRange(markdown, { startLine: 3, endLine: 2 })).toEqual({
      startLine: 2,
      endLine: 3,
    });
    expect(normalizeLineRange(markdown, { startLine: 0, endLine: 99 })).toEqual({
      startLine: 1,
      endLine: 4,
    });
    expect(normalizeLineRange(markdown, { startLine: 5, endLine: 9 })).toBeNull();
    expect(normalizeLineRange(markdown, { startLine: -3, endLine: 0 })).toBeNull();
    expect(normalizeLineRange(markdown, { startLine: 1.5, endLine: 2 })).toBeNull();
  });

  it.each(["\n", "\r\n", "\r"])("keeps displayed lines selectable with trailing %j", (eol) => {
    const content = `one${eol}two${eol}`;
    const lines = listMarkdownLines(content);
    expect(lines).toEqual(["one", "two"]);
    expect(
      extractLineSelection(content, { startLine: lines.length, endLine: lines.length }),
    ).toEqual({
      startLine: 2,
      endLine: 2,
      text: "two",
    });
    expect(
      normalizeLineRange(content, { startLine: lines.length + 1, endLine: lines.length + 1 }),
    ).toBeNull();
  });

  it("extracts the selected lines", () => {
    expect(extractLineSelection(markdown, { startLine: 2, endLine: 3 })).toEqual({
      startLine: 2,
      endLine: 3,
      text: "two\nthree",
    });
  });

  it("finds the source lines of a rendered selection, failing closed when they are ambiguous", () => {
    const source = "# Plan\n\nSame line\n\n- item **bold** text\n\nSame line\n\n- [ ] task\n";
    const renderedNodes = [
      "Plan",
      "\n",
      "Same line",
      "\n",
      "item ",
      "bold",
      " text",
      "\n",
      "Same line",
      "\n",
      "task",
      "\n",
    ];
    const rendered = renderedNodes.join("");
    const at = (nodeText: string, occurrence: number, offset: number) => {
      let nodeStart = -1;
      for (let seen = 0; seen < occurrence; seen++) {
        nodeStart = rendered.indexOf(nodeText, nodeStart + 1);
      }
      return { nodeText, nodeStart, offset };
    };
    for (const newline of ["\n", "\r\n"]) {
      const resolve = (start: ReturnType<typeof at>, end: ReturnType<typeof at>) =>
        resolveRenderedSelection(source.replaceAll("\n", newline), renderedNodes, start, end);

      expect(resolve(at("Same line", 2, 0), at("Same line", 2, 9))).toEqual({
        startLine: 7,
        endLine: 7,
        text: "Same line",
      });
      expect(resolve(at("item ", 1, 0), at("bold", 1, 4))?.startLine).toBe(5);
      expect(resolve(at("Plan", 1, 0), at("Same line", 1, 4))).toMatchObject({
        startLine: 1,
        endLine: 3,
      });
      for (const paragraph of ["Edit this paragraph.", "Edit this\nparagraph."]) {
        const boundary = { nodeText: paragraph, nodeStart: "Heading\n".length };
        expect(
          resolveRenderedSelection(
            `# Heading\n\n${paragraph}`.replaceAll("\n", newline),
            ["Heading", "\n", paragraph],
            { ...boundary, offset: 0 },
            { ...boundary, offset: paragraph.length },
          ),
        ).toEqual({
          startLine: 3,
          endLine: paragraph.includes("\n") ? 4 : 3,
          text: paragraph,
        });
      }
    }
    for (const suffix of [" and foo bar", " and foo  bar"]) {
      expect(
        resolveRenderedSelection(
          `foo **bar**${suffix}`,
          ["foo ", "bar", suffix],
          { nodeText: "foo ", nodeStart: 0, offset: 0 },
          { nodeText: "bar", nodeStart: 4, offset: 3 },
        ),
      ).toBeNull();
    }
    const spaced = { nodeText: "foo foo", nodeStart: 0 };
    for (const [from, to] of [
      [0, 4],
      [3, 7],
      [3, 4],
    ] as const) {
      expect
        .soft(
          resolveRenderedSelection(
            spaced.nodeText,
            [spaced.nodeText],
            { ...spaced, offset: from },
            { ...spaced, offset: to },
          ),
        )
        .toBeNull();
    }
    const repeated = { nodeText: "to be or not to be", nodeStart: 0 };
    expect(
      resolveRenderedSelection(
        "to be or not to be\n",
        [repeated.nodeText],
        { ...repeated, offset: 13 },
        { ...repeated, offset: 18 },
      ),
    ).toBeNull();
    expect(
      resolveRenderedSelection("Same\n\n[link](Same)\n", ["Same", "\n", "link"], at("Same", 1, 0), {
        nodeText: "Same",
        nodeStart: 0,
        offset: 4,
      }),
    ).toBeNull();
    for (const linked of [
      "[a](url)**b**\n\nab\n\n[x](ab)",
      "[a][first]**b**\n\nab\n\n[x][last]\n\n[first]: url\n[last]: ab",
      "[a]**b**\n\nab\n\n[x]\n\n[a]: url\n[x]: ab",
    ]) {
      expect(
        resolveRenderedSelection(
          linked,
          ["a", "b", "\n", "ab", "\n", "x"],
          { nodeText: "ab", nodeStart: 3, offset: 0 },
          { nodeText: "ab", nodeStart: 3, offset: 2 },
        ),
      ).toBeNull();
    }
    expect(
      resolveRenderedSelection(
        "Same\n\nS&#97;me\n\n[link](https://example.com/Same)\n",
        ["Same", "\n", "Same", "\n", "link", "\n"],
        { nodeText: "Same", nodeStart: 5, offset: 0 },
        { nodeText: "Same", nodeStart: 5, offset: 4 },
      ),
    ).toBeNull();
  });
});

describe("buildMarkdownRevisionPrompt", () => {
  const markdown = "# Title\n\nIntro text\n\n```ts\ncode\n```\n\nEnd";

  it("quotes each selection beside its request, in document order", () => {
    const prompt = buildMarkdownRevisionPrompt({
      title: "Spec",
      artifactId: "artifact-1",
      markdown,
      comments: [
        { startLine: 9, endLine: 9, comment: "Expand the ending" },
        { startLine: 3, endLine: 1, comment: "  Tighten the intro " },
      ],
    });
    expect(prompt).toContain('the markdown artifact "Spec" (id: artifact-1)');
    expect(prompt).toContain(
      "1. lines 1-3\n```markdown\n# Title\n\nIntro text\n```\nRequest: Tighten the intro",
    );
    expect(prompt).toContain("2. line 9\n```markdown\nEnd\n```\nRequest: Expand the ending");
  });

  it("uses a fence longer than any backtick run in the quote", () => {
    const prompt = buildMarkdownRevisionPrompt({
      title: "Spec",
      markdown,
      comments: [{ startLine: 5, endLine: 7, comment: "Rename" }],
    });
    expect(prompt).toContain("````markdown\n```ts\ncode\n```\n````");
  });

  it("returns null when no comment can be resolved", () => {
    expect(
      buildMarkdownRevisionPrompt({
        title: "Spec",
        markdown,
        comments: [
          { startLine: 50, endLine: 60, comment: "Out of range" },
          { startLine: 1, endLine: 1, comment: "   " },
        ],
      }),
    ).toBeNull();
  });

  it("asks for a whole-document revision without quoting the document", () => {
    expect(
      buildMarkdownDocumentRevisionPrompt({
        title: "Spec",
        artifactId: "artifact-1",
        comment: "  Make it shorter ",
      }),
    ).toBe(
      [
        'Revise the markdown artifact "Spec" (id: artifact-1) as requested below.',
        "Read its current version first, then save the result as a new version of the artifact.",
        "",
        "Request: Make it shorter",
      ].join("\n"),
    );
    expect(buildMarkdownDocumentRevisionPrompt({ title: "Spec", comment: "   " })).toBeNull();
  });
});

describe("buildUnifiedDiff", () => {
  it("returns an empty string for identical text", () => {
    expect(buildUnifiedDiff("a\nb\n", "a\nb\n")).toBe("");
    expect(buildUnifiedDiff("", "")).toBe("");
  });

  it("renders a replacement with context and labels", () => {
    expect(buildUnifiedDiff("a\nb\nc\n", "a\nB\nc\n", { oldLabel: "v1", newLabel: "v2" })).toBe(
      ["--- v1", "+++ v2", "@@ -1,3 +1,3 @@", " a", "-b", "+B", " c"].join("\n"),
    );
  });

  it("splits distant changes into separate hunks with correct offsets", () => {
    const oldLines = Array.from({ length: 20 }, (_, index) => `line${index + 1}`);
    const newLines = [...oldLines];
    newLines[1] = "changed2";
    newLines.splice(17, 1);
    const diff = buildUnifiedDiff(oldLines.join("\n"), newLines.join("\n"), { contextLines: 1 });
    expect(diff.split("\n").filter((line) => line.startsWith("@@"))).toEqual([
      "@@ -1,3 +1,3 @@",
      "@@ -17,3 +17,2 @@",
    ]);
    expect(diff).toContain("-line18");
  });

  it("merges hunks whose context touches", () => {
    const diff = buildUnifiedDiff("1\n2\n3\n4\n5\n", "1\nx\n3\ny\n5\n", { contextLines: 1 });
    expect(diff.match(/^@@/gm)).toHaveLength(1);
  });

  it("handles insertion into and deletion of everything", () => {
    expect(buildUnifiedDiff("", "a\nb")).toBe(
      ["--- old", "+++ new", "@@ -0,0 +1,2 @@", "+a", "+b"].join("\n"),
    );
    expect(buildUnifiedDiff("a", "")).toBe(
      ["--- old", "+++ new", "@@ -1 +0,0 @@", "-a"].join("\n"),
    );
  });

  it("treats CRLF and LF text as the same lines", () => {
    expect(buildUnifiedDiff("a\r\nb\r\n", "a\nb\n")).toBe("");
  });

  it("falls back to a full replacement for very large middles", () => {
    const oldText = Array.from({ length: 2100 }, (_, index) => `o${index}`).join("\n");
    const newText = Array.from({ length: 2100 }, (_, index) => `n${index}`).join("\n");
    const diff = buildUnifiedDiff(oldText, newText, { contextLines: 0 });
    expect(diff.split("\n").filter((line) => line.startsWith("-o"))).toHaveLength(2100);
    expect(diff.split("\n").filter((line) => line.startsWith("+n"))).toHaveLength(2100);
  });
});
