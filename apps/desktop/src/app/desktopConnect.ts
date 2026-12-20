declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;

const buildKey =
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__.trim();

// A configured deployment owns the whole authentication flow.
const hasPrivateConnect = Boolean(buildKey);

export function officialConnectEnabled(enabled: boolean): boolean | null {
  return hasPrivateConnect ? null : enabled;
}
