export const CHROME_EXTENSION_PROTOCOL_VERSION = 2;
export const CHROME_EXTENSION_ROUTE = "/api/chrome-extension/ws";
export const CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE = 4426;
export const CHROME_EXTENSION_REPLACED_CLOSE_CODE = 4409;
export const CHROME_EXTENSION_PAIRING_LABEL = "Chrome extension";
export const CHROME_EXTENSION_CODE_PREFIX = "t3chrome:";

export function isChromeExtensionServer(url: URL) {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
    !url.username &&
    !url.password
  );
}
