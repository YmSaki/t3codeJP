import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_WINDOW_DRAFT_TEXT_LENGTH,
  MAX_WINDOW_IMAGE_COORDINATE,
  MAX_WINDOW_SCROLL_PIXELS,
} from "@t3tools/contracts/desktopWindowCapture";
import { Ajv } from "ajv";
import * as Effect from "effect/Effect";

import type * as DesktopWindowCaptureChannel from "../windowCapture/DesktopWindowCaptureChannel.ts";
import * as WindowCaptureMcp from "./WindowCaptureMcp.ts";

const capture: DesktopWindowCaptureChannel.DesktopWindowCaptureChannel["Service"] = {
  available: true,
  capture: () => Effect.die("A draft input must not capture an image"),
  input: () => Effect.succeed({ _tag: "input_approval_required", approvalCode: "012345" } as const),
  endShare: () => Effect.void,
};

const observation = { observationId: "observation-1" };
const open = { _tag: "openDraft", ...observation };
const fill = { _tag: "fillDraft", ...observation, text: "draft" };
const maxText = "🧪".repeat(MAX_WINDOW_DRAFT_TEXT_LENGTH);
const key = { _tag: "key", ...observation, key: "Ctrl+K" };
const scroll = { _tag: "scroll", ...observation, direction: "up", pixels: 1 };
const element = { _tag: "clickElement", ...observation, ref: "element-1" };
const pixel = { _tag: "clickPixel", imageId: "image-1", x: 0, y: MAX_WINDOW_IMAGE_COORDINATE };

function verifyInput(operation: "input" | "control", payload: unknown, valid: boolean) {
  return Effect.gen(function* () {
    const schema =
      operation === "input"
        ? WindowCaptureMcp.draftInputSchema
        : WindowCaptureMcp.controlInputSchema;
    const validate = new Ajv().compile(schema);
    expect(validate(payload)).toBe(valid);
    const outcome = yield* WindowCaptureMcp.handle(
      capture,
      {
        environmentId: EnvironmentId.make("window-qa"),
        requestNamespace: "window-qa",
        transportSessionId: "mcp-qa",
        thread: undefined,
        client: { sessionId: "oauth-qa", label: "Window QA", access: "approval-required" },
        capabilities: new Set(),
        issuedAt: 1,
      },
      payload,
      operation,
    );
    expect(outcome.structuredContent).toEqual(
      valid
        ? { status: "input_approval_required", approvalCode: "012345" }
        : { status: "invalid_arguments" },
    );
  });
}

it.effect.each([
  ["open", open, true],
  ["fill", fill, true],
  ["open cannot carry text", { ...open, text: "draft" }, false],
  ["fill requires text", { _tag: "fillDraft", ...observation }, false],
  ["fill rejects empty text", { ...fill, text: "" }, false],
  ["maximum ID", { ...open, observationId: "x".repeat(64) }, true],
  ["empty ID", { ...open, observationId: "" }, false],
  ["overlong ID", { ...open, observationId: "x".repeat(65) }, false],
  ["maximum text length in characters", { ...fill, text: maxText }, true],
  ["overlong text", { ...fill, text: maxText + "a" }, false],
] as const)("agrees on draft input in discovery and execution (%s)", ([, payload, valid]) =>
  verifyInput("input", payload, valid),
);

it.effect.each([
  ["key", key, true],
  ["empty observation", { ...key, observationId: "" }, false],
  ["maximum ID", { ...key, observationId: "🧪".repeat(64) }, true],
  ["overlong ID", { ...key, observationId: "x".repeat(65) }, false],
  ["cross-operation x", { ...key, x: 2 }, false],
  ["scroll minimum", scroll, true],
  ["scroll maximum", { ...scroll, pixels: MAX_WINDOW_SCROLL_PIXELS }, true],
  ["scroll floor", { ...scroll, pixels: 0 }, false],
  ["scroll ceiling", { ...scroll, pixels: MAX_WINDOW_SCROLL_PIXELS + 1 }, false],
  ["scroll cannot carry ref", { ...scroll, ref: "element-1" }, false],
  ["element", element, true],
  ["empty ref", { ...element, ref: "" }, false],
  ["element cannot carry image ID", { ...element, imageId: "image-1" }, false],
  ["pixel boundaries", pixel, true],
  ["pixel floor", { ...pixel, x: -1 }, false],
  ["pixel ceiling", { ...pixel, y: MAX_WINDOW_IMAGE_COORDINATE + 1 }, false],
  ["pixel fraction", { ...pixel, x: 0.5 }, false],
  ["pixel cannot carry observation ID", { ...pixel, ...observation }, false],
] as const)("agrees on control input in discovery and execution (%s)", ([, payload, valid]) =>
  verifyInput("control", payload, valid),
);
