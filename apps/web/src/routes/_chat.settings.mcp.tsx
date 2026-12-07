import { createFileRoute } from "@tanstack/react-router";

import { ManagedMcpSettingsPanel } from "../components/settings/ManagedMcpSettings";

export const Route = createFileRoute("/_chat/settings/mcp")({
  component: ManagedMcpSettingsPanel,
});
