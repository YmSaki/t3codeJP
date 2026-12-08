import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import type { BrowserProfileId } from "./browserProfile.ts";

/** Bumped when the extension and server stop understanding each other's messages. */
export const CHROME_EXTENSION_PROTOCOL_VERSION = 1;
export const CHROME_EXTENSION_ROUTE = "/api/chrome-extension/ws";
/** Preview tabs opened with this profile live in the user's own signed-in Chrome. */
export const CHROME_BROWSER_PROFILE_ID: BrowserProfileId = "chrome";
/** The pairing label shown under Sharing & access, so the extension can be revoked there. */
export const CHROME_EXTENSION_PAIRING_LABEL = "Chrome extension";

const ChromeTabId = Schema.Int;
const RequestId = Schema.Int;

export const ChromeExtensionBrowser = Schema.Struct({
  /** Chrome, Edge, Brave, or another Chromium browser, as its user agent names it. */
  name: TrimmedNonEmptyString,
  version: Schema.String,
});
export type ChromeExtensionBrowser = typeof ChromeExtensionBrowser.Type;

/** Requests the server sends; each is answered by a `result` with the same id. */
export const ChromeExtensionRequest = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("openTab"),
    id: RequestId,
    url: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("closeTab"), id: RequestId, tabId: ChromeTabId }),
  Schema.Struct({ type: Schema.Literal("attach"), id: RequestId, tabId: ChromeTabId }),
  Schema.Struct({ type: Schema.Literal("detach"), id: RequestId, tabId: ChromeTabId }),
  Schema.Struct({ type: Schema.Literal("tabInfo"), id: RequestId, tabId: ChromeTabId }),
  Schema.Struct({
    type: Schema.Literal("cdp"),
    id: RequestId,
    tabId: ChromeTabId,
    method: TrimmedNonEmptyString,
    params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** A child target's flat session, such as an out-of-process iframe's. */
    sessionId: Schema.optional(Schema.String),
  }),
]);
export type ChromeExtensionRequest = typeof ChromeExtensionRequest.Type;

export const ChromeExtensionServerMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("welcome"),
    protocolVersion: Schema.Int,
    serverVersion: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("request"), request: ChromeExtensionRequest }),
]);
export type ChromeExtensionServerMessage = typeof ChromeExtensionServerMessage.Type;

export const ChromeExtensionTabInfo = Schema.Struct({
  tabId: ChromeTabId,
  url: Schema.String,
  title: Schema.String,
  userAgent: Schema.String,
});
export type ChromeExtensionTabInfo = typeof ChromeExtensionTabInfo.Type;

export const ChromeExtensionMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    protocolVersion: Schema.Int,
    extensionVersion: TrimmedNonEmptyString,
    browser: ChromeExtensionBrowser,
  }),
  Schema.Struct({
    type: Schema.Literal("result"),
    id: RequestId,
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("cdpEvent"),
    tabId: ChromeTabId,
    method: TrimmedNonEmptyString,
    params: Schema.optional(Schema.Unknown),
    sessionId: Schema.optional(Schema.String),
  }),
  /** The debugger let go: the tab closed, the user cancelled, or DevTools took it. */
  Schema.Struct({
    type: Schema.Literal("detached"),
    tabId: ChromeTabId,
    reason: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]);
export type ChromeExtensionMessage = typeof ChromeExtensionMessage.Type;

/** WebSocket close code telling the extension to update instead of reconnecting. */
export const CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE = 4426;
/** WebSocket close code for a connection another extension instance replaced. */
export const CHROME_EXTENSION_REPLACED_CLOSE_CODE = 4409;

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

const CONNECTION_CODE_PREFIX = "t3chrome:";
const encodeConnectionCodeJson = Schema.encodeSync(
  Schema.fromJsonString(ChromeExtensionConnectionCode),
);

export const encodeChromeExtensionConnectionCode = (code: ChromeExtensionConnectionCode) =>
  CONNECTION_CODE_PREFIX +
  btoa(String.fromCodePoint(...new TextEncoder().encode(encodeConnectionCodeJson(code))));

export const ChromePermissionDecision = Schema.Literals(["allow", "ask", "deny"]);
export type ChromePermissionDecision = typeof ChromePermissionDecision.Type;

export const ChromeApprovalChoice = Schema.Literals([
  "allow_once",
  "allow_site",
  "allow_all",
  "deny",
]);
export type ChromeApprovalChoice = typeof ChromeApprovalChoice.Type;

export const ChromeSiteRule = Schema.Struct({
  /** Exact host (`example.com`) or wildcard subdomain (`*.example.com`). */
  pattern: TrimmedNonEmptyString,
  browse: Schema.optionalKey(ChromePermissionDecision),
  download: Schema.optionalKey(ChromePermissionDecision),
});
export type ChromeSiteRule = typeof ChromeSiteRule.Type;

export const ChromeExtensionDeveloperMode = Schema.Struct({
  fullCdpAccess: Schema.Boolean,
  allowPaymentAndPasswordInFullAccess: Schema.Boolean,
});
export type ChromeExtensionDeveloperMode = typeof ChromeExtensionDeveloperMode.Type;

export const ChromeExtensionPermissions = Schema.Struct({
  enabled: Schema.Boolean,
  fullAccess: Schema.Boolean,
  historyAccess: ChromePermissionDecision,
  useWebMcpByDefault: Schema.Boolean,
  defaultSitePolicy: Schema.Struct({
    browse: ChromePermissionDecision,
    download: ChromePermissionDecision,
  }),
  siteRules: Schema.Array(ChromeSiteRule),
  developerMode: ChromeExtensionDeveloperMode,
});
export type ChromeExtensionPermissions = typeof ChromeExtensionPermissions.Type;

export const DEFAULT_CHROME_EXTENSION_PERMISSIONS: ChromeExtensionPermissions = {
  enabled: true,
  fullAccess: false,
  historyAccess: "ask",
  useWebMcpByDefault: true,
  defaultSitePolicy: {
    browse: "ask",
    download: "ask",
  },
  siteRules: [],
  developerMode: {
    fullCdpAccess: false,
    allowPaymentAndPasswordInFullAccess: false,
  },
};
