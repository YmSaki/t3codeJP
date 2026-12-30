import { describe, expect, it } from "vite-plus/test";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";

import { createKeybindingsUpdateToastController } from "./KeybindingsUpdateToast.logic";

function keybindingsUpdated(issueMessages: ReadonlyArray<string>): ServerConfigStreamEvent {
  return {
    version: 1,
    type: "keybindingsUpdated",
    payload: {
      keybindings: [],
      issues: issueMessages.map((message, index) => ({
        kind: "keybindings.invalid-entry" as const,
        message,
        index,
      })),
    },
  };
}

describe("keybindings update toast", () => {
  it("shows one warning when a save and the file watcher report the same issue", () => {
    const controller = createKeybindingsUpdateToastController();
    const invalid = { _tag: "InvalidConfiguration", message: "unknown command" };

    expect(controller.handle(keybindingsUpdated(["unknown command"]), 0)).toEqual(invalid);
    expect(controller.handle(keybindingsUpdated(["unknown command"]), 100)).toBeNull();

    expect(controller.handle(keybindingsUpdated(["bad shortcut"]), 200)).toEqual({
      _tag: "InvalidConfiguration",
      message: "bad shortcut",
    });

    expect(controller.handle(keybindingsUpdated(["bad shortcut"]), 5_000)).toEqual({
      _tag: "InvalidConfiguration",
      message: "bad shortcut",
    });
    expect(controller.handle(keybindingsUpdated([]), 5_100)).toEqual({ _tag: "Success" });
    expect(controller.handle(keybindingsUpdated([]), 5_200)).toBeNull();
  });
});
