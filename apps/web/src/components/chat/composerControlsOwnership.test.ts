import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  collapsed: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("keeps default permissions reachable when a profile locks the model picker", () => {
    const pinned = { ...base, profilePinned: true };
    expect(resolveComposerControlsOwnership(pinned)).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
    expect(
      resolveComposerControlsOwnership({ ...pinned, collapsed: true, measuredHiddenBlockCount: 1 }),
    ).toMatchObject({ overflowShowsPermissions: true, pickerOwnsModeShortcut: false });
  });
  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });
});
