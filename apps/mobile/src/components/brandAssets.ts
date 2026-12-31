import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/fork/development/apple-touch-icon.png")
    : appVariant === "preview"
      ? require("../../../../assets/fork/nightly/apple-touch-icon.png")
      : require("../../../../assets/fork/production/apple-touch-icon.png");
