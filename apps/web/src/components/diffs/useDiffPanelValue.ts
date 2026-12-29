import { useState } from "react";

// A hidden panel drops its subscriptions but keeps the matching editor mounted for unsent drafts.
export function useDiffPanelValue<T>(
  scope: string | null,
  value: T | null,
  visible: boolean,
  pending = false,
): T | null {
  const [last, setLast] = useState<{ scope: string; value: T } | null>(null);
  if (last?.scope === scope && (!visible || (pending && value === null))) return last.value;
  if (visible && scope !== null && value !== null) {
    if (last?.scope !== scope || last.value !== value) setLast({ scope, value });
  } else if (last !== null) {
    setLast(null);
  }
  return visible ? value : null;
}
