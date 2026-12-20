import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ExportedConfig } from "expo/config-plugins";
import { afterEach, expect, it } from "vite-plus/test";

import withWidgetLogoAsset from "./withWidgetLogoAsset.cjs";

const projectRoot = NodePath.resolve(import.meta.dirname, "..");
// FORK_MOBILE_ICON_PATHS.widgetMark; `vp run icons:check` keeps it in sync with assets/fork/icon.svg.
const forkMark = NodePath.resolve(projectRoot, "../../assets/fork/widget-mark.svg");
const platformRoots: string[] = [];

afterEach(() => {
  for (const root of platformRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

it("compiles the T3CodeJP mark into the widget asset catalog", async () => {
  const platformProjectRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "widget-logo-"));
  platformRoots.push(platformProjectRoot);
  const config: ExportedConfig = withWidgetLogoAsset({ name: "T3CodeJP", slug: "t3codejp" });
  const dangerous = config.mods?.ios?.dangerous;
  if (!dangerous) throw new Error("withWidgetLogoAsset registers no iOS dangerous mod");
  await dangerous({
    ...config,
    modResults: undefined,
    modRawConfig: config,
    modRequest: {
      projectRoot,
      platformProjectRoot,
      platform: "ios",
      modName: "dangerous",
      introspect: false,
    },
  });

  const catalog = NodePath.join(platformProjectRoot, "ExpoWidgetsTarget/Assets.xcassets");
  expect(NodeFS.readdirSync(catalog).toSorted()).toEqual(["Contents.json", "ProductMark.imageset"]);
  const imageSet = NodePath.join(catalog, "ProductMark.imageset");
  const contents = JSON.parse(
    NodeFS.readFileSync(NodePath.join(imageSet, "Contents.json"), "utf8"),
  );
  expect(contents.images).toEqual([{ idiom: "universal", filename: "ProductMark.svg" }]);
  expect(contents.properties["template-rendering-intent"]).toBe("template");
  expect(NodeFS.readdirSync(imageSet).toSorted()).toEqual(["Contents.json", "ProductMark.svg"]);
  expect(NodeFS.readFileSync(NodePath.join(imageSet, "ProductMark.svg"), "utf8")).toBe(
    NodeFS.readFileSync(forkMark, "utf8"),
  );
});
