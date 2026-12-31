import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { composerPromptLink, promptLinkFor } from "./copyPromptLink";

describe("composerPromptLink", () => {
  it.each(["", "https://app.t3.codes"])(
    "keeps prompts local when the hosted origin is %j",
    (origin) => {
      vi.stubEnv("VITE_HOSTED_APP_URL", origin);
      try {
        expect(promptLinkFor("private draft")).toBeNull();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  it("shares a draft's context chips as their labels, as a sent message's link does", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
    const image = formatComposerContextReference({
      kind: "image",
      contextId: "image_abc" as ComposerContextId,
      label: "screenshot.png",
    });
    useComposerDraftStore.getState().setPrompt(target, `Why does ${image} look wrong?`);

    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.fork.example");
    try {
      const link = composerPromptLink({
        target,
        project: undefined,
        providers: [],
        threadModelSelection: null,
        threadStarted: false,
        withContext: false,
      });

      expect(link).not.toBeNull();
      const parsed = parseNewThreadLink(new URL(link!).search);
      expect(parsed).toMatchObject({
        ok: true,
        value: { prompt: { text: "Why does screenshot.png look wrong?" } },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the first line's indentation, as a sent message does", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
    useComposerDraftStore.getState().setPrompt(target, '    if ready:\n        print("go")\n');

    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.fork.example");
    try {
      const link = composerPromptLink({
        target,
        project: undefined,
        providers: [],
        threadModelSelection: null,
        threadStarted: false,
        withContext: false,
      });

      expect(link).not.toBeNull();
      const parsed = parseNewThreadLink(new URL(link!).search);
      expect(parsed).toMatchObject({
        ok: true,
        value: { prompt: { text: '    if ready:\n        print("go")' } },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
