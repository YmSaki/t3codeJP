import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  MetaProjectCreateInput,
  MetaProjectId,
  MetaProjectUpdateInput,
} from "@t3tools/contracts/metaProject";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { metaProjectAppearancePatch } from "./MetaProjectDialog.core";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const encodeCreate = Schema.encodeSync(MetaProjectCreateInput);
const encodeUpdate = Schema.encodeSync(MetaProjectUpdateInput);

it("omits appearance at the RPC boundary for legacy servers and unchanged drafts", () => {
  const initial = { icon: "cpu", color: "info" } as const;
  const next = { icon: "globe", color: "success" } as const;
  for (const appearanceCapability of [undefined, false, true]) {
    const descriptor = decodeDescriptor({
      environmentId: "environment-1",
      label: "Hub",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.32",
      capabilities: {
        repositoryIdentity: true,
        ...(appearanceCapability === undefined
          ? {}
          : { metaProjectAppearance: appearanceCapability }),
      },
    });
    const supported = descriptor.capabilities.metaProjectAppearance === true;
    const create = encodeCreate({
      title: "Platform",
      instructionsMd: "Rules",
      members: [],
      ...metaProjectAppearancePatch(supported, null, next),
    });
    expect(create).toEqual({
      title: "Platform",
      instructionsMd: "Rules",
      members: [],
      ...(supported ? { appearance: next } : {}),
    });
    for (const draft of [initial, next]) {
      const update = encodeUpdate({
        metaProjectId: MetaProjectId.make("mp-1"),
        title: "Renamed",
        description: "Description",
        instructionsMd: "Rules",
        ...metaProjectAppearancePatch(supported, initial, draft),
      });
      expect(update).toEqual({
        metaProjectId: "mp-1",
        title: "Renamed",
        description: "Description",
        instructionsMd: "Rules",
        ...(supported && draft !== initial ? { appearance: next } : {}),
      });
    }
  }
});
