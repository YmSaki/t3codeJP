import { PrimaryConnectionTarget, SshConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { chromeExtensionAccess, chromeExtensionConsent } from "./chromeExtension.core";

const environmentId = EnvironmentId.make("local");
const thread = { environmentId, threadId: ThreadId.make("conversation") };
const primary = new PrimaryConnectionTarget({
  environmentId,
  label: "Local",
  httpBaseUrl: "http://localhost:3000",
  wsBaseUrl: "ws://localhost:3000",
});
const desktop = { desktop: true, canControl: true };
const capabilities = { chromeExtensionControl: true, chromeExtensionPairing: true };

it("keeps pairing available in settings without subscribing to control from unsupported chats", () => {
  const web = { desktop: false, canControl: true };
  expect(chromeExtensionAccess(primary, capabilities, web)).toBe("pairing");
  expect(chromeExtensionAccess(primary, capabilities, web, thread)).toBeNull();
  const legacy = { chromeExtensionPairing: true };
  expect(chromeExtensionAccess(primary, legacy, desktop)).toBe("pairing");
  expect(chromeExtensionAccess(primary, legacy, desktop, thread)).toBeNull();
  expect(
    chromeExtensionAccess(primary, capabilities, { ...desktop, canControl: false }, thread),
  ).toBeNull();
  expect(chromeExtensionAccess(primary, capabilities, desktop, thread)).toBe("control");
  expect(
    chromeExtensionAccess(primary, capabilities, desktop, {
      ...thread,
      environmentId: EnvironmentId.make("other"),
    }),
  ).toBeNull();
});

it("excludes remote primaries, forwarded connections and a remote socket behind a local HTTP URL", () => {
  for (const target of [
    new PrimaryConnectionTarget({ ...primary, httpBaseUrl: "https://remote.example" }),
    new PrimaryConnectionTarget({ ...primary, wsBaseUrl: "wss://remote.example" }),
    new SshConnectionTarget({ environmentId, connectionId: "ssh", label: "SSH" }),
  ]) {
    expect(chromeExtensionAccess(target, capabilities, desktop)).toBeNull();
    expect(chromeExtensionAccess(target, capabilities, desktop, thread)).toBeNull();
  }
});

it("shows the exact pending request only while enabled in its initiating chat", () => {
  const pending = {
    threadId: thread.threadId,
    requestId: "one",
    action: "open" as const,
    url: "https://example.test/a%2Fb?x=1&y=2#section",
  };
  const control = { connectionId: "client", enabled: true, pending };
  expect(chromeExtensionConsent(control, thread)).toEqual(pending);
  expect(
    chromeExtensionConsent(control, { ...thread, threadId: ThreadId.make("other") }),
  ).toBeNull();
  expect(chromeExtensionConsent({ ...control, enabled: false }, thread)).toBeNull();
  expect(chromeExtensionConsent(undefined, thread)).toBeNull();
});
