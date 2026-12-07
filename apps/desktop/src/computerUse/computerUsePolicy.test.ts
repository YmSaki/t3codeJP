import { describe, expect, it } from "vite-plus/test";

import {
  deliveringToolNames,
  listTools,
  needsForeground,
  prepareCall,
  toToolResult,
  type DriverCallResult,
} from "./computerUsePolicy.ts";

const tools = [
  {
    name: "click",
    description: "Click an element. More detail follows.",
    inputSchema: {
      type: "object",
      properties: { pid: {}, delivery_mode: {}, foreground_fallback: {} },
    },
  },
  {
    name: "get_window_state",
    description: "Read a window.",
    inputSchema: { type: "object", properties: { pid: {}, screenshot_out_file: {} } },
  },
  { name: "set_config", description: "Change driver config.", inputSchema: { type: "object" } },
];
const delivering = deliveringToolNames(tools);

describe("prepareCall", () => {
  it("refuses tools outside the allowlist", () => {
    for (const tool of ["set_config", "run_script", "bring_to_front", "clipboard_read"]) {
      expect(prepareCall(tool, {}, delivering).ok).toBe(false);
    }
  });

  it("pins delivery to the background whatever the agent asked", () => {
    const prepared = prepareCall(
      "click",
      { pid: 1, delivery_mode: "foreground", foreground_fallback: true },
      delivering,
    );
    expect(prepared).toEqual({
      ok: true,
      delivers: true,
      arguments: { pid: 1, delivery_mode: "background" },
    });
  });

  it("keeps a run_steps batch in the background and checks every step's tool", () => {
    const prepared = prepareCall(
      "run_steps",
      {
        foreground_fallback: true,
        delivery_mode: "foreground",
        steps: [
          { tool: "click", args: { pid: 1, delivery_mode: "foreground" } },
          { hotkey: { keys: ["ctrl", "b"], delivery_mode: "foreground" } },
          { wait_for: { text: "Done" } },
        ],
        observe: { screenshot_out_file: "C:/x.png" },
      },
      delivering,
    );
    expect(prepared).toEqual({
      ok: true,
      delivers: false,
      arguments: {
        delivery_mode: "background",
        steps: [
          { tool: "click", args: { pid: 1 } },
          { hotkey: { keys: ["ctrl", "b"] } },
          { wait_for: { text: "Done" } },
        ],
        observe: {},
      },
    });
    for (const step of [{ tool: "run_script" }, { clipboard_read: {} }, { run_steps: {} }]) {
      expect(prepareCall("run_steps", { steps: [step] }, delivering).ok).toBe(false);
    }
  });

  it("drops file outputs and adds no delivery to tools without one", () => {
    expect(
      prepareCall("get_window_state", { pid: 1, screenshot_out_file: "C:/x.png" }, delivering),
    ).toEqual({ ok: true, delivers: false, arguments: { pid: 1 } });
  });
});

it("asks for the foreground only when the background action did not land", () => {
  const cases: ReadonlyArray<[DriverCallResult, boolean]> = [
    [{ isError: true, structuredContent: { code: "background_unavailable" } }, true],
    [{ isError: true, structuredContent: { code: "window_target_not_found" } }, false],
    [{ isError: false, structuredContent: { code: "background_unavailable" } }, false],
    [
      {
        isError: false,
        structuredContent: {
          effect: "unverifiable",
          escalation: { target: "foreground", reason: "delivery_failed" },
        },
      },
      true,
    ],
    [
      {
        isError: false,
        structuredContent: { escalation: { target: "foreground", reason: "effect_unconfirmed" } },
      },
      false,
    ],
    [
      {
        isError: false,
        structuredContent: { escalation: { target: "pixel", reason: "route_unavailable" } },
      },
      false,
    ],
  ];
  for (const [result, expected] of cases) expect(needsForeground(result)).toBe(expected);
});

describe("listTools", () => {
  it("names allowed tools without their schemas", () => {
    const [content] = listTools(tools, undefined, "Use it well.").content;
    expect(content).toEqual({
      type: "text",
      text: expect.stringContaining("- click: Click an element."),
    });
    expect(JSON.stringify(content)).not.toContain("set_config");
    expect(JSON.stringify(content)).not.toContain("delivery_mode");
  });

  it("returns schemas without arguments T3 Code owns", () => {
    const [content] = listTools(tools, ["click", "set_config"], "").content;
    const parsed = JSON.parse(content?.type === "text" ? content.text : "");
    expect(parsed.tools.map((tool: { name: string }) => tool.name)).toEqual(["click"]);
    expect(Object.keys(parsed.tools[0].inputSchema.properties)).toEqual(["pid"]);
    expect(parsed.unavailable).toEqual(["set_config"]);
  });
});

it("keeps text and image content and drops other kinds", () => {
  expect(
    toToolResult({
      content: [
        { type: "text", text: "ok" },
        { type: "image", data: "AA==", mimeType: "image/png" },
        { type: "resource", uri: "x" },
      ],
      structuredContent: { windows: [] },
    }),
  ).toEqual({
    isError: false,
    content: [
      { type: "text", text: "ok" },
      { type: "image", data: "AA==", mimeType: "image/png" },
    ],
    structuredContent: { windows: [] },
  });
});

it("bounds oversized results so agents do not spill them to files", () => {
  const huge = "x".repeat(50_000);
  const result = toToolResult({
    content: [{ type: "text", text: huge }],
    structuredContent: { apps: [huge] },
  });
  expect(result.structuredContent).toBeUndefined();
  const [content] = result.content;
  expect(content?.type === "text" && content.text.length).toBeLessThan(21_000);
});
