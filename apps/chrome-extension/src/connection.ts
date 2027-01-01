import {
  CHROME_EXTENSION_CODE_PREFIX,
  isChromeExtensionServer,
} from "@t3tools/contracts/chromeExtensionProtocol";
import type {
  ChromeExtensionBrowser,
  ChromeExtensionConnectionCode,
} from "@t3tools/contracts/chromeExtension";

/** What the popup shows; `unpaired` and `unauthorized` need the user to paste a new code. */
export type ExtensionState =
  | { readonly state: "unpaired" }
  | { readonly state: "connecting"; readonly serverUrl: string }
  | { readonly state: "connected"; readonly serverUrl: string; readonly serverVersion: string }
  | { readonly state: "disconnected"; readonly serverUrl: string; readonly retryInSeconds: number }
  | { readonly state: "unauthorized"; readonly serverUrl: string }
  | { readonly state: "incompatible"; readonly serverUrl: string }
  | { readonly state: "replaced"; readonly serverUrl: string };

export function decodeConnectionCode(text: string): ChromeExtensionConnectionCode | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(CHROME_EXTENSION_CODE_PREFIX)) return undefined;
  try {
    const binary = atob(trimmed.slice(CHROME_EXTENSION_CODE_PREFIX.length));
    const value: unknown = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(binary, (char) => char.codePointAt(0) ?? 0)),
    );
    if (typeof value !== "object" || value === null) return undefined;
    const { v, url, credential } = value as Record<string, unknown>;
    if (v !== 1 || typeof url !== "string" || typeof credential !== "string") return undefined;
    const parsed = new URL(url);
    if (!isChromeExtensionServer(parsed) || !credential.trim()) return undefined;
    return { v: 1, url: parsed.origin, credential };
  } catch {
    return undefined;
  }
}

/** The WebSocket URL for the extension route, from the server's http(s) origin. */
export function socketUrl(serverUrl: string, route: string, ticket: string): string {
  const url = new URL(route, serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  return url.toString();
}

/** Capped exponential backoff, so a server that is down is not hammered. */
export function retryDelaySeconds(attempt: number): number {
  return Math.min(30, 2 ** Math.min(attempt, 5));
}

interface UserAgentBrand {
  readonly brand: string;
  readonly version: string;
}

/** Names the Chromium browser from its user-agent brands, preferring a real product over Chromium. */
export function browserFromBrands(
  brands: ReadonlyArray<UserAgentBrand> | undefined,
  userAgent: string,
): ChromeExtensionBrowser {
  const real = (brands ?? []).filter(
    (brand) => !/not.?a.?brand/i.test(brand.brand) && brand.brand !== "Chromium",
  );
  const pick = real[0] ?? (brands ?? []).find((brand) => brand.brand === "Chromium");
  if (pick) return { name: pick.brand, version: pick.version };
  const chrome = /Chrome\/([\d.]+)/.exec(userAgent);
  return { name: "Chromium", version: chrome?.[1] ?? "" };
}
