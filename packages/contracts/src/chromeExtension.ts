import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CHROME_EXTENSION_CODE_PREFIX } from "./chromeExtensionProtocol.ts";

export const ChromeExtensionBrowser = Schema.Struct({
  /** Chrome, Edge, Brave, or another Chromium browser, as its user agent names it. */
  name: TrimmedNonEmptyString,
  version: Schema.String,
});
export type ChromeExtensionBrowser = typeof ChromeExtensionBrowser.Type;

export const ChromeExtensionServerMessage = Schema.Struct({
  type: Schema.Literal("welcome"),
  protocolVersion: Schema.Int,
  serverVersion: Schema.String,
});
export type ChromeExtensionServerMessage = typeof ChromeExtensionServerMessage.Type;

export const ChromeExtensionMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    protocolVersion: Schema.Int,
    extensionVersion: TrimmedNonEmptyString,
    browser: ChromeExtensionBrowser,
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]);
export type ChromeExtensionMessage = typeof ChromeExtensionMessage.Type;

export const ChromeExtensionStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("disconnected") }),
  Schema.Struct({
    state: Schema.Literal("connected"),
    extensionVersion: Schema.String,
    browser: ChromeExtensionBrowser,
    connectedAt: Schema.String,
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
