import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";

import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadDetails } from "../../state/threads";

import { shouldTickStreamHaptic, type StreamingMessageMark } from "./threadStreamHaptics.logic";
function latestStreamingAssistantMessage(
  thread: EnvironmentThread | null,
): StreamingMessageMark | null {
  const messages = thread?.projection.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant" && message.streaming) {
      return { id: message.id, textLength: message.text.length };
    }
  }
  return null;
}

const streamHapticsFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    // The first snapshot only seeds the mark: opening a thread mid-stream is silent.
    let seeded = false;
    let previous: StreamingMessageMark | null = null;
    let lastTickAt = 0;
    // Opt-in: stay silent until saved preferences load and streaming haptics are enabled.
    let enabled = false;
    get.subscribe(
      mobilePreferencesAtom,
      (preferences) => {
        enabled =
          AsyncResult.isSuccess(preferences) && preferences.value.streamingHapticsEnabled === true;
      },
      { immediate: true },
    );
    // `subscribe`, not `get`: a rebuild per streaming tick would reset the mark.
    get.subscribe(
      environmentThreadDetails.threadAtom(ref),
      (thread) => {
        const latest = latestStreamingAssistantMessage(thread);
        const now = Date.now();
        const tick =
          seeded && shouldTickStreamHaptic({ enabled, previous, latest, lastTickAt, now });
        seeded = true;
        previous = latest;
        if (!tick) return;
        lastTickAt = now;
        void Haptics.selectionAsync();
      },
      { immediate: true },
    );
  }).pipe(Atom.withLabel(`thread-stream-haptics:${key}`));
});

// A thread without server detail (a draft) has no reply to stream.
const noStreamHaptics = Atom.make<void>(undefined).pipe(
  Atom.withLabel("thread-stream-haptics:none"),
);

/** Mount while the thread is on screen to tick haptics as its reply streams. */
export function threadStreamHaptics(ref: ScopedThreadRef | null): Atom.Atom<void> {
  return ref === null ? noStreamHaptics : streamHapticsFamily(threadKey(ref));
}
