import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/fork/development/ios-1024.png")
    : appVariant === "preview"
      ? require("../../../../assets/fork/nightly/ios-1024.png")
      : require("../../../../assets/fork/production/ios-1024.png");
