import {
  DESKTOP_APP_ID,
  PRODUCT_NAME,
  PRODUCT_SLUG,
} from "../../packages/shared/src/productIdentity.ts";

export function resolveMobileAppIdentity(variant: string | undefined) {
  if (variant !== "development" && variant !== "preview" && variant !== "production") {
    throw new Error("APP_VARIANT must be development, preview, or production.");
  }

  const { suffix, label } = {
    development: { suffix: "dev", label: " Dev" },
    preview: { suffix: "preview", label: " Preview" },
    production: { suffix: "", label: "" },
  }[variant];
  const name = PRODUCT_NAME + label;
  // Expo prebuild removes non-alphanumeric characters from the iOS project name.
  const iosScheme = name.replace(/[^a-zA-Z0-9]/g, "");
  return {
    variant,
    name,
    appId: suffix ? `${DESKTOP_APP_ID}.${suffix}` : DESKTOP_APP_ID,
    scheme: suffix ? `${PRODUCT_SLUG}-${suffix}` : PRODUCT_SLUG,
    iosScheme,
    iosWorkspace: `${iosScheme}.xcworkspace`,
    iosApp: `${iosScheme}.app`,
  };
}

export const mobileDevClient = resolveMobileAppIdentity("development");
