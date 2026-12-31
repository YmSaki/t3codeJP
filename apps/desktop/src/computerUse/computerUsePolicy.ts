import type { ComputerUseContent, ComputerUseToolResult } from "@t3tools/contracts/desktopComputer";

/**
 * Driver tools an agent may call. Left out: tools that front a window or move the real pointer
 * outside the foreground gate, read the clipboard, change driver config, record, update, or
 * install, and `run_script`, whose code would slip past these checks. `run_steps` is checked step by step.
 */
const COMPUTER_USE_TOOLS: ReadonlySet<string> = new Set([
  "list_apps",
  "list_windows",
  "get_window_state",
  "verify_state",
  "launch_app",
  "set_window_frame",
  "invoke_menu",
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "press_key",
  "hotkey",
  "set_value",
  "scroll",
  "get_screen_size",
  "get_desktop_state",
  "get_cursor_position",
  "zoom",
  "parse_visual_regions",
  "page",
  "get_browser_state",
  "browser_prepare",
  "browser_navigate",
  "browser_motion_policy",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_pointer",
  "browser_dialog",
  "check_permissions",
  "get_guide",
  "start_session",
  "get_session",
  "list_sessions",
  "end_session",
  "run_steps",
]);

const STEP_FIELDS = new Set(["tool", "args", "wait_for", "expect", "timeout_ms"]);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Arguments only T3 Code sets: delivery is the foreground gate's call, and the driver writes no files for an agent. */
const RESERVED_ARGUMENTS = ["delivery_mode", "foreground_fallback", "screenshot_out_file"];

export type DeliveryMode = "background" | "foreground";

export interface DriverTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: { readonly properties?: Record<string, unknown> } & Record<
    string,
    unknown
  >;
}

export interface DriverCallResult {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
}

export const textResult = (text: string, isError = true): ComputerUseToolResult => ({
  isError,
  content: [{ type: "text", text }],
});

export type PreparedCall =
  | { readonly ok: true; readonly arguments: Record<string, unknown>; readonly delivers: boolean }
  | { readonly ok: false; readonly result: ComputerUseToolResult };

const withoutReservedArguments = (args: Readonly<Record<string, unknown>>) => {
  const kept: Record<string, unknown> = { ...args };
  for (const key of RESERVED_ARGUMENTS) delete kept[key];
  return kept;
};

/** A step names its tool as `tool`, or as its one key outside the step fields. */
const prepareStep = (step: unknown): Record<string, unknown> | string => {
  if (!isRecord(step)) return "Each run_steps step must be an object.";
  const kept = withoutReservedArguments(step);
  const named: string[] = [];
  if (typeof kept.tool === "string") {
    named.push(kept.tool);
  } else {
    for (const [key, value] of Object.entries(kept)) {
      if (STEP_FIELDS.has(key)) continue;
      named.push(key);
      if (isRecord(value)) kept[key] = withoutReservedArguments(value);
    }
  }
  if (isRecord(kept.args)) kept.args = withoutReservedArguments(kept.args);
  const refused = named.find((tool) => tool === "run_steps" || !COMPUTER_USE_TOOLS.has(tool));
  return refused === undefined ? kept : `Computer Use does not run \`${refused}\` in run_steps.`;
};

export const prepareCall = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  deliveringTools: ReadonlySet<string>,
): PreparedCall => {
  if (!COMPUTER_USE_TOOLS.has(tool)) {
    return {
      ok: false,
      result: textResult(
        `Computer Use does not run \`${tool}\`. Call \`computer_tools\` for the tools it runs.`,
      ),
    };
  }
  const prepared = withoutReservedArguments(args);
  if (tool === "run_steps") {
    const steps = Array.isArray(prepared.steps) ? prepared.steps.map(prepareStep) : [];
    const refused = steps.find((step) => typeof step === "string");
    if (typeof refused === "string") return { ok: false, result: textResult(refused) };
    if (isRecord(prepared.observe)) prepared.observe = withoutReservedArguments(prepared.observe);
    // Background only: replaying a batch in front would repeat the steps that already ran.
    return {
      ok: true,
      arguments: { ...prepared, steps, delivery_mode: "background" },
      delivers: false,
    };
  }
  const delivers = deliveringTools.has(tool);
  // Explicit, because the driver never escalates a call that names background itself.
  if (delivers) prepared.delivery_mode = "background";
  return { ok: true, arguments: prepared, delivers };
};

export const withDelivery = (
  args: Readonly<Record<string, unknown>>,
  mode: DeliveryMode,
): Record<string, unknown> => ({ ...args, delivery_mode: mode });

/** Reasons the driver gives when a background action did not land, rather than landed unconfirmed. */
const NOT_DELIVERED = new Set(["route_unavailable", "delivery_failed"]);

/**
 * Input the target app drops unless it is in front. Windows refuses with `background_unavailable`;
 * macOS reports success with an `escalation` to the foreground.
 */
export const needsForeground = (result: DriverCallResult): boolean => {
  const structured = result.structuredContent;
  if (!isRecord(structured)) return false;
  if (result.isError === true) return structured.code === "background_unavailable";
  const escalation = structured.escalation;
  return (
    isRecord(escalation) &&
    escalation.target === "foreground" &&
    typeof escalation.reason === "string" &&
    NOT_DELIVERED.has(escalation.reason)
  );
};

export const deliveringToolNames = (tools: ReadonlyArray<DriverTool>): ReadonlySet<string> =>
  new Set(
    tools
      .filter((tool) => tool.inputSchema?.properties?.delivery_mode !== undefined)
      .map((tool) => tool.name),
  );

const firstSentence = (text: string | undefined) => {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  const end = flat.search(/\.(\s|$)/);
  return end === -1 ? flat.slice(0, 200) : flat.slice(0, end + 1);
};

const withoutReserved = (tool: DriverTool): DriverTool => {
  const properties = tool.inputSchema?.properties;
  if (!properties) return tool;
  const kept = Object.fromEntries(
    Object.entries(properties).filter(([key]) => !RESERVED_ARGUMENTS.includes(key)),
  );
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: kept } };
};

/**
 * Every schema together runs to hundreds of kilobytes, so the bare listing names each tool
 * and the agent asks for the schemas it will use.
 */
export const listTools = (
  tools: ReadonlyArray<DriverTool>,
  names: ReadonlyArray<string> | undefined,
  instructions: string,
): ComputerUseToolResult => {
  const allowed = tools.filter((tool) => COMPUTER_USE_TOOLS.has(tool.name));
  if (names === undefined) {
    const lines = allowed.map((tool) => `- ${tool.name}: ${firstSentence(tool.description)}`);
    return textResult(
      [
        instructions.trim(),
        "",
        "Tools (pass `names` to `computer_tools` for their input schemas):",
        ...lines,
      ].join("\n"),
      false,
    );
  }
  const wanted = new Set(names);
  const selected = allowed.filter((tool) => wanted.has(tool.name)).map(withoutReserved);
  const unknown = names.filter((name) => !selected.some((tool) => tool.name === name));
  return {
    isError: false,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          { tools: selected, ...(unknown.length > 0 ? { unavailable: unknown } : {}) },
          null,
          1,
        ),
      },
    ],
  };
};

const toContent = (item: unknown): ComputerUseContent | undefined => {
  if (typeof item !== "object" || item === null) return undefined;
  const record = item as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") {
    return { type: "text", text: record.text };
  }
  if (
    record.type === "image" &&
    typeof record.data === "string" &&
    typeof record.mimeType === "string"
  ) {
    return { type: "image", data: record.data, mimeType: record.mimeType };
  }
  return undefined;
};

/** Agents spill larger results to files they may not be allowed to read. */
const MAX_RESULT_TEXT_CHARS = 20_000;

const boundedText = (text: string) =>
  text.length <= MAX_RESULT_TEXT_CHARS
    ? text
    : `${text.slice(0, MAX_RESULT_TEXT_CHARS)}\n[Cut at ${MAX_RESULT_TEXT_CHARS} characters. Narrow the call, for example with a filter or query.]`;

export const toToolResult = (result: DriverCallResult): ComputerUseToolResult => {
  const structured = result.structuredContent;
  // The text content carries the same result, so oversized structured content is dropped, not cut.
  const keepStructured =
    structured !== undefined && JSON.stringify(structured).length <= MAX_RESULT_TEXT_CHARS;
  return {
    isError: result.isError === true,
    content: (result.content ?? []).flatMap((item) => {
      const content = toContent(item);
      if (!content) return [];
      return [content.type === "text" ? { ...content, text: boundedText(content.text) } : content];
    }),
    ...(keepStructured ? { structuredContent: structured } : {}),
  };
};
