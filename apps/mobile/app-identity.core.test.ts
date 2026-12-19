import { expect, it } from "vite-plus/test";

import { resolveMobileAppIdentity } from "./app-identity.core.mts";

it.each([
  ["development", "io.github.ymsaki.t3codejp.dev", "t3codejp-dev", "T3CodeJPDev"],
  ["preview", "io.github.ymsaki.t3codejp.preview", "t3codejp-preview", "T3CodeJPPreview"],
])("resolves the fork's %s dev client", (variant, appId, scheme, xcodeName) => {
  expect(resolveMobileAppIdentity(variant)).toMatchObject({
    appId,
    scheme,
    iosWorkspace: `${xcodeName}.xcworkspace`,
    iosScheme: xcodeName,
    iosApp: `${xcodeName}.app`,
  });
});

it.each([undefined, "", "prod"])("rejects an unresolved or invalid variant %j", (variant) => {
  expect(() => resolveMobileAppIdentity(variant)).toThrow("APP_VARIANT");
});
