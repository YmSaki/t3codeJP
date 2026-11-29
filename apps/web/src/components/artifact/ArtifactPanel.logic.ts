import {
  buildMarkdownDocumentRevisionPrompt,
  buildMarkdownRevisionPrompt,
} from "@t3tools/shared/markdownArtifact.core";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";

const parseLineInput = (text: string) => (text.trim() === "" ? undefined : Number(text));

/**
 * `range` is `null` while the line inputs are collapsed. No line given asks for the whole
 * document, one line given selects that line, and `null` comes back for an empty comment or a
 * range outside the document.
 */
export function buildMarkdownRevisionAction(input: {
  readonly artifactId: string;
  readonly title: string;
  readonly markdown: string;
  readonly comment: string;
  readonly range: { readonly start: string; readonly end: string } | null;
  readonly selection?: { readonly text: string; readonly version: number } | null;
}) {
  if (input.selection?.text.trim()) {
    const promptText = buildMarkdownDocumentRevisionPrompt({
      artifactId: input.artifactId,
      title: input.title,
      comment:
        input.comment.trim() === ""
          ? ""
          : `Revise only the selected passage; keep unselected content unchanged.\nSelected rendered text from version ${input.selection.version}: ${JSON.stringify(input.selection.text)}\n\n${input.comment}`,
    });
    return promptText === null
      ? null
      : {
          actionName: "revise_markdown_selection",
          payload: { selectedText: input.selection.text, version: input.selection.version },
          promptText,
        };
  }
  const start = input.range === null ? undefined : parseLineInput(input.range.start);
  const end = input.range === null ? undefined : parseLineInput(input.range.end);
  const startLine = start ?? end;
  const endLine = end ?? start;

  if (startLine === undefined || endLine === undefined) {
    const promptText = buildMarkdownDocumentRevisionPrompt({
      artifactId: input.artifactId,
      title: input.title,
      comment: input.comment,
    });
    return promptText === null
      ? null
      : { actionName: "revise_markdown_document", payload: {}, promptText };
  }

  const promptText = buildMarkdownRevisionPrompt({
    artifactId: input.artifactId,
    title: input.title,
    markdown: input.markdown,
    comments: [{ startLine, endLine, comment: input.comment }],
  });
  return promptText === null
    ? null
    : { actionName: "revise_markdown_selection", payload: { startLine, endLine }, promptText };
}

/** `null` when the offset is not a task box or the box is already in the requested state. */
export function reviseMarkdownTask(markdown: string, markerOffset: number, checked: boolean) {
  const content = setMarkdownTaskChecked(markdown, markerOffset, checked);
  if (content === markdown) return null;
  const label = /^[^\r\n]*/
    .exec(markdown.slice(markerOffset + 3))?.[0]
    .trim()
    .slice(0, 400);
  // Stored with the version for the agent to read, so it stays in one language.
  return { content, summary: `${checked ? "Checked" : "Unchecked"} "${label || "task"}"` };
}
