export interface BufferedAnalyticsEvent {
  readonly uuid: string;
  readonly event: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly capturedAt: string;
}

export interface OwnerObservation {
  readonly key: string;
  readonly observedBy: "server" | "client";
}

export interface BufferState {
  readonly events: ReadonlyArray<BufferedAnalyticsEvent>;
  readonly owners: Readonly<Record<OwnerObservation["observedBy"], ReadonlySet<string>>>;
}

// Each observer has its own cap so client reports cannot crowd out the server's owners.
const MAX_RECORDED_OWNERS = 1_000;

export function enqueueEvent(
  current: BufferState,
  event: BufferedAnalyticsEvent,
  maxBufferedEvents: number,
  owner?: OwnerObservation,
) {
  const seen = owner === undefined ? undefined : current.owners[owner.observedBy];
  if (
    owner !== undefined &&
    seen !== undefined &&
    (seen.has(owner.key) || seen.size >= MAX_RECORDED_OWNERS)
  ) {
    return [{ size: current.events.length, dropped: false }, current] as const;
  }
  const appended = [...current.events, event];
  const events =
    appended.length > maxBufferedEvents
      ? appended.slice(appended.length - maxBufferedEvents)
      : appended;
  return [
    { size: events.length, dropped: events.length !== appended.length },
    {
      events,
      owners:
        owner === undefined || seen === undefined
          ? current.owners
          : { ...current.owners, [owner.observedBy]: new Set(seen).add(owner.key) },
    },
  ] as const;
}
