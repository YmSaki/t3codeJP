import { minuteTick, minuteTickToEpochMs } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

export function getNowMinuteMs(): number {
  return minuteTickToEpochMs(minuteTick.getSnapshot());
}

export function useNowMinuteMs(): number {
  return useSyncExternalStore(minuteTick.subscribe, getNowMinuteMs, getNowMinuteMs);
}

export function useNowMinute(): string {
  return useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot);
}
