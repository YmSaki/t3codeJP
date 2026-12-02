import { expect, it } from "@effect/vitest";
import { EnvironmentId, MAX_WINDOW_DRAFT_TEXT_LENGTH } from "@t3tools/contracts";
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
  Effect.gen(function* () {
    const validate = new Ajv().compile(WindowCaptureMcp.draftInputSchema);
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
      "input",
    );
    expect(outcome.structuredContent).toEqual(
      valid
        ? { status: "input_approval_required", approvalCode: "012345" }
        : { status: "invalid_arguments" },
    );
  }),
);
