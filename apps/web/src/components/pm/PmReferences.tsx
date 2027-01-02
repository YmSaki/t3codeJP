import { pmPlanLink, pmThreadLinks } from "@t3tools/client-runtime/state/pmBoard";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";

function Reference({ url }: { readonly url: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="block text-xs wrap-anywhere text-primary underline underline-offset-2 hover:text-foreground"
    >
      {url}
    </a>
  );
}

export function PmPlanReferences({ values }: { readonly values: readonly string[] }) {
  return [...new Set(values)].map((value) => {
    const url = pmPlanLink(value);
    return url ? (
      <Reference key={url} url={url} />
    ) : (
      <span key={value} className="block text-xs wrap-anywhere text-muted-foreground">
        {value}
      </span>
    );
  });
}

export function PmThreadLinks(target: ScopedThreadRef) {
  const shell = useQuietThreadShell(target);
  const canRead = useEnvironmentScope(shell?.environmentId ?? null, AuthOrchestrationReadScope);
  if (!canRead) return null;
  return pmThreadLinks(shell).map((url) => <Reference key={url} url={url} />);
}
