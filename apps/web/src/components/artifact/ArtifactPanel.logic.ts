import { ARTIFACT_PROMPT_TEXT_MAX_LENGTH } from "@t3tools/contracts/artifact";
import {
  buildMarkdownDocumentRevisionPrompt,
  buildMarkdownRevisionPrompt,
  MARKDOWN_SELECTION_REVISION_ACTION,
  type MarkdownLineComment,
  type MarkdownLineRange,
} from "@t3tools/shared/markdownArtifact.core";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";

const parseLineInput = (text: string) => (text.trim() === "" ? undefined : Number(text));

const rejected = (reason: "invalid" | "stale" | "unresolved" | "tooLong") =>
  ({ ok: false, reason }) as const;

const accepted = (action: {
  readonly actionName: string;
  readonly payload: Record<string, number>;
  readonly promptText: string | null;
}) =>
  action.promptText === null
    ? rejected("invalid")
    : action.promptText.length > ARTIFACT_PROMPT_TEXT_MAX_LENGTH
      ? rejected("tooLong")
      : ({ ok: true, action: { ...action, promptText: action.promptText } } as const);

/**
 * `range` is `null` while the line inputs are collapsed. No line given asks for the whole
 * document, one line given selects that line. A selection carries the source lines it was
 * resolved to in the displayed version, or `null` when it could not be placed.
 */
export function buildMarkdownRevisionAction(input: {
  readonly artifactId: string;
  readonly title: string;
  readonly markdown: string;
  readonly comment: string;
  readonly displayedVersion: number;
  readonly currentVersion: number;
  readonly range: { readonly start: string; readonly end: string } | null;
  readonly selection?: {
    readonly text: string;
    readonly version: number;
    readonly lines: MarkdownLineRange | null;
  } | null;
}) {
  if (input.comment.trim() === "") return rejected("invalid");
  // Quoted lines come from the displayed version; a newer one would be revised without them.
  const quotesStaleLines = input.displayedVersion !== input.currentVersion;
  const prompt = (comment: MarkdownLineComment) =>
    buildMarkdownRevisionPrompt({
      artifactId: input.artifactId,
      title: input.title,
      markdown: input.markdown,
      comments: [comment],
    });

  if (input.selection) {
    const { lines, text, version } = input.selection;
    if (quotesStaleLines || version !== input.displayedVersion) {
      return rejected("stale");
    }
    if (lines === null) return rejected("unresolved");
    return accepted({
      actionName: MARKDOWN_SELECTION_REVISION_ACTION,
      payload: { ...lines, version },
      // Model-facing, so it stays in one language.
      promptText: prompt({
        ...lines,
        comment: `Revise only the selected passage; keep unselected content unchanged.\nSelected rendered text from version ${version}: ${JSON.stringify(text)}\n\n${input.comment}`,
      }),
    });
  }

  const start = input.range === null ? undefined : parseLineInput(input.range.start);
  const end = input.range === null ? undefined : parseLineInput(input.range.end);
  const startLine = start ?? end;
  const endLine = end ?? start;
  if (startLine === undefined || endLine === undefined) {
    return accepted({
      actionName: "revise_markdown_document",
      payload: {},
      promptText: buildMarkdownDocumentRevisionPrompt({
        artifactId: input.artifactId,
        title: input.title,
        comment: input.comment,
      }),
    });
  }
  if (quotesStaleLines) return rejected("stale");
  return accepted({
    actionName: MARKDOWN_SELECTION_REVISION_ACTION,
    payload: { startLine, endLine, version: input.displayedVersion },
    promptText: prompt({ startLine, endLine, comment: input.comment }),
  });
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
