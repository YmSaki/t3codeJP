import { expect, it } from "vite-plus/test";

import { relayDashboardCharts } from "./monitoring.ts";

it("matches relay connect spans only under the configured deployment origin", () => {
  const origin = "https://preview.relay.example.org";
  const chart = relayDashboardCharts("traces", origin).find(({ id }) => id === "connect-phases");
  expect(chart?.query.apl).toContain(
    'kind == "client" and url startswith "https://preview.relay.example.org/v1/environments/" and url endswith "/connect"',
  );
});
