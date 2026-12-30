import type {
  MetaProjectAppearance,
  MetaProjectColorToken,
  MetaProjectIconName,
} from "@t3tools/contracts/metaProject";
import { View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";

const symbols = {
  layers: "square.stack.3d.up",
  cpu: "cpu",
  globe: "globe",
  box: "cube",
  code: "chevron.left.forwardslash.chevron.right",
  smartphone: "iphone",
} satisfies Record<MetaProjectIconName, AppSymbolName>;

const tones = {
  default: { background: "bg-primary", tint: "accent-primary-foreground" },
  info: { background: "bg-update", tint: "accent-update-foreground" },
  success: {
    background: "bg-adaptive-emerald-500-a12-a16",
    tint: "accent-adaptive-emerald-700-300",
  },
  warning: { background: "bg-warning", tint: "accent-warning-foreground" },
  error: { background: "bg-danger", tint: "accent-danger-foreground" },
  secondary: { background: "bg-secondary", tint: "accent-secondary-foreground" },
} satisfies Record<MetaProjectColorToken, { background: string; tint: string }>;

export function MetaProjectAppearanceIcon(props: {
  readonly appearance: MetaProjectAppearance | null | undefined;
}) {
  const appearance = props.appearance ?? { icon: "layers", color: "secondary" };
  const tone = tones[appearance.color];
  return (
    <View className={`size-6 items-center justify-center rounded ${tone.background}`}>
      <SymbolView name={symbols[appearance.icon]} size={16} tintColorClassName={tone.tint} />
    </View>
  );
}
