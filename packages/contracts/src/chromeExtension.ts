import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CHROME_EXTENSION_CODE_PREFIX } from "./chromeExtensionProtocol.ts";

export const ChromeExtensionBrowser = Schema.Struct({
  /** Chrome, Edge, Brave, or another Chromium browser, as its user agent names it. */
  name: TrimmedNonEmptyString,
  version: Schema.String,
});
export type ChromeExtensionBrowser = typeof ChromeExtensionBrowser.Type;

export const ChromeExtensionControl = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["enable", "disable"]),
    connectionId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literals(["allow", "deny"]),
    connectionId: TrimmedNonEmptyString,
    requestId: TrimmedNonEmptyString,
  }),
]);
export type ChromeExtensionControl = typeof ChromeExtensionControl.Type;

export const ChromeExtensionAction = Schema.Struct({
  type: Schema.Literals(["open", "status"]),
  requestId: TrimmedNonEmptyString,
  tabKey: TrimmedNonEmptyString,
  url: Schema.String,
});
export type ChromeExtensionAction = typeof ChromeExtensionAction.Type;

export const ChromeExtensionServerMessage = Schema.Union([
  ChromeExtensionAction,
  Schema.Struct({
    type: Schema.Literal("welcome"),
    protocolVersion: Schema.Int,
    serverVersion: Schema.String,
  }),
]);
export type ChromeExtensionServerMessage = typeof ChromeExtensionServerMessage.Type;

export const ChromeExtensionMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    protocolVersion: Schema.Int,
    extensionVersion: TrimmedNonEmptyString,
    browser: ChromeExtensionBrowser,
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
  Schema.Struct({
    type: Schema.Literal("result"),
    requestId: TrimmedNonEmptyString,
    outcome: Schema.Literals(["loading", "ready", "failed"]),
  }),
]);
export type ChromeExtensionMessage = typeof ChromeExtensionMessage.Type;

export const ChromeExtensionStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("disconnected") }),
  Schema.Struct({
    state: Schema.Literal("connected"),
    extensionVersion: Schema.String,
    browser: ChromeExtensionBrowser,
    connectedAt: Schema.String,
    control: Schema.optional(
      Schema.Struct({
        connectionId: TrimmedNonEmptyString,
        enabled: Schema.Boolean,
        pending: Schema.optional(
          Schema.Struct({
            requestId: TrimmedNonEmptyString,
            threadId: ThreadId,
            action: Schema.Literals(["open", "status"]),
            url: Schema.String,
          }),
        ),
      }),
    ),
  }),
  /** The last extension that tried to connect speaks another protocol version. */
  Schema.Struct({
    state: Schema.Literal("incompatible"),
    extensionVersion: Schema.String,
    extensionProtocolVersion: Schema.Int,
    serverProtocolVersion: Schema.Int,
  }),
]);
export type ChromeExtensionStatus = typeof ChromeExtensionStatus.Type;

/** What the user pastes into the extension: where the server is and a one-time pairing credential. */
export const ChromeExtensionConnectionCode = Schema.Struct({
  v: Schema.Literal(1),
  url: TrimmedNonEmptyString,
  credential: TrimmedNonEmptyString,
});
export type ChromeExtensionConnectionCode = typeof ChromeExtensionConnectionCode.Type;

const encodeConnectionCodeJson = Schema.encodeSync(
  Schema.fromJsonString(ChromeExtensionConnectionCode),
);

export const encodeChromeExtensionConnectionCode = (code: ChromeExtensionConnectionCode) =>
  CHROME_EXTENSION_CODE_PREFIX +
  btoa(String.fromCodePoint(...new TextEncoder().encode(encodeConnectionCodeJson(code))));
