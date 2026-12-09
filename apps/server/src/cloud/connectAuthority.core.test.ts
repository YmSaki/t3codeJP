import { describe, expect, it } from "@effect/vitest";

import { relayLinkSuspension } from "./connectAuthority.core.ts";

describe("relayLinkSuspension", () => {
  it.each([
    ["https://relay.example.test", "https://relay.example.test", null],
    ["https://relay.example.test/", "https://relay.example.test", null],
    ["https://old-relay.example.test", "https://relay.example.test", "relay_changed"],
    ["http://relay.example.test", "https://relay.example.test", "relay_changed"],
    ["not a url", "https://relay.example.test", "relay_changed"],
    ["https://relay.example.test", null, "relay_unconfigured"],
  ] as const)("a link through %s with relay %s configured: %s", (stored, configured, expected) => {
    expect(relayLinkSuspension(stored, configured)).toBe(expected);
  });
});
