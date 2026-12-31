import { encodeChromeExtensionConnectionCode } from "@t3tools/contracts/chromeExtension";
import { describe, expect, it } from "vite-plus/test";

import { browserFromBrands, decodeConnectionCode, socketUrl } from "./connection.ts";

describe("decodeConnectionCode", () => {
  it("reads what the web app encodes, keeping only the server origin", () => {
    const code = encodeChromeExtensionConnectionCode({
      v: 1,
      url: "http://127.0.0.1:3773/settings/browser",
      credential: "secret-é",
    });
    expect(decodeConnectionCode(`  ${code}\n`)).toEqual({
      v: 1,
      url: "http://127.0.0.1:3773",
      credential: "secret-é",
    });
  });

  it.each([
    ...["https://remote.example", "http://localhost@server", "http://user@localhost"].map(
      (url) =>
        [url, encodeChromeExtensionConnectionCode({ v: 1, url, credential: "code" })] as const,
    ),
    ["no prefix", "abc"],
    ["bad base64", "t3chrome:%%%"],
    [
      "wrong version",
      `t3chrome:${btoa(JSON.stringify({ v: 2, url: "http://a", credential: "c" }))}`,
    ],
    [
      "non-http url",
      `t3chrome:${btoa(JSON.stringify({ v: 1, url: "file:///x", credential: "c" }))}`,
    ],
  ] as const)("rejects %s", (_name, text) => {
    expect(decodeConnectionCode(text)).toBeUndefined();
  });
});

it("opens the socket on the server's scheme", () => {
  expect(socketUrl("https://box.example", "/api/x", "t k")).toBe(
    "wss://box.example/api/x?wsTicket=t+k",
  );
  expect(socketUrl("http://127.0.0.1:3773", "/api/x", "t")).toBe(
    "ws://127.0.0.1:3773/api/x?wsTicket=t",
  );
});

it("names the real browser rather than Chromium or a GREASE brand", () => {
  expect(
    browserFromBrands(
      [
        { brand: "Not)A;Brand", version: "8" },
        { brand: "Chromium", version: "138" },
        { brand: "Microsoft Edge", version: "138" },
      ],
      "",
    ),
  ).toEqual({ name: "Microsoft Edge", version: "138" });
  expect(browserFromBrands(undefined, "Mozilla/5.0 Chrome/138.0.1.2 Safari/537.36")).toEqual({
    name: "Chromium",
    version: "138.0.1.2",
  });
});
