import type { useGT } from "gt-react";

export function metaProjectRoleLabel(role: string, gt: ReturnType<typeof useGT>): string {
  switch (role) {
    case "frontend":
      return gt("Frontend");
    case "backend":
      return gt("Backend");
    case "infra":
      return gt("Infra");
    case "docs":
      return gt("Docs");
    case "mobile":
      return gt("Mobile");
    case "shared":
      return gt("Shared");
    case "other":
      return gt("Other");
    default:
      return role;
  }
}
