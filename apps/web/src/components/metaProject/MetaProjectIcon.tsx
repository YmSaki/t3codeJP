import type { MetaProjectAppearance, MetaProjectIconName } from "@t3tools/contracts/metaProject";
import { BoxIcon, Code2Icon, CpuIcon, GlobeIcon, LayersIcon, SmartphoneIcon } from "lucide-react";

export const DEFAULT_META_PROJECT_APPEARANCE: MetaProjectAppearance = {
  icon: "layers",
  color: "secondary",
};

export function MetaProjectIcon(props: {
  readonly icon: MetaProjectIconName;
  readonly className?: string | undefined;
}) {
  switch (props.icon) {
    case "layers":
      return <LayersIcon className={props.className} />;
    case "cpu":
      return <CpuIcon className={props.className} />;
    case "globe":
      return <GlobeIcon className={props.className} />;
    case "box":
      return <BoxIcon className={props.className} />;
    case "code":
      return <Code2Icon className={props.className} />;
    case "smartphone":
      return <SmartphoneIcon className={props.className} />;
  }
}
