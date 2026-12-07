import type { ComputerUseContent, ComputerUseToolResult } from "@t3tools/contracts";

/**
 * Driver tools an agent may call. Left out: tools that front a window or move the real pointer
 * outside the foreground gate, read the clipboard, change driver config, record, update, or
 * install, and `run_steps`/`run_script`, whose nested calls would slip past these checks.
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
]);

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
  const prepared: Record<string, unknown> = { ...args };
  for (const key of RESERVED_ARGUMENTS) delete prepared[key];
  const delivers = deliveringTools.has(tool);
  // Explicit, because the driver never escalates a call that names background itself.
  if (delivers) prepared.delivery_mode = "background";
  return { ok: true, arguments: prepared, delivers };
};

export const withDelivery = (
  args: Readonly<Record<string, unknown>>,
  mode: DeliveryMode,
): Record<string, unknown> => ({ ...args, delivery_mode: mode });

/** The driver's refusal for input the target app drops unless it is in front. */
export const isBackgroundUnavailable = (result: DriverCallResult): boolean => {
  const structured = result.structuredContent;
  return (
    result.isError === true &&
    typeof structured === "object" &&
    structured !== null &&
    (structured as { code?: unknown }).code === "background_unavailable"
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

export const toToolResult = (result: DriverCallResult): ComputerUseToolResult => ({
  isError: result.isError === true,
  content: (result.content ?? []).flatMap((item) => {
    const content = toContent(item);
    return content ? [content] : [];
  }),
  ...(result.structuredContent === undefined
    ? {}
    : { structuredContent: result.structuredContent }),
});
