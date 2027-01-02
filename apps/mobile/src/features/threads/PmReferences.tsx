import { pmPlanLink, pmThreadLinks } from "@t3tools/client-runtime/state/pmBoard";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";

function Reference({ url }: { readonly url: string }) {
  return (
    <Text
      accessibilityRole="link"
      className="py-1 text-sm text-primary underline"
      onPress={() => void tryOpenExternalUrl(url)}
    >
      {url}
    </Text>
  );
}

export function PmPlanReferences({ values }: { readonly values: readonly string[] }) {
  return [...new Set(values)].map((value) => {
    const url = pmPlanLink(value);
    return url ? (
      <Reference key={url} url={url} />
    ) : (
      <Text key={value} className="text-sm text-foreground">
        {value}
      </Text>
    );
  });
}

export function PmThreadLinks(target: ScopedThreadRef) {
  const shell = useQuietThreadShell(target);
  const canRead = useEnvironmentScope(shell?.environmentId ?? null, AuthOrchestrationReadScope);
  if (!canRead) return null;
  const links = pmThreadLinks(shell);
  return links.length ? (
    <View className="px-4 pb-2">
      {links.map((url) => (
        <Reference key={url} url={url} />
      ))}
    </View>
  ) : null;
}
