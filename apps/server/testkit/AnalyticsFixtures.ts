import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AnalyticsService } from "../src/telemetry/AnalyticsService.ts";

/** Record events in tests without reading an install ID or starting a delivery loop. */
export const makeTestAnalytics = (
  record: AnalyticsService["Service"]["record"] = () => Effect.void,
) =>
  AnalyticsService.of({
    status: Effect.succeed({ source: "unconfigured" }),
    record,
    flush: Effect.void,
    recordOwners: () => Effect.void,
  });

export const layerTestAnalytics = Layer.succeed(AnalyticsService, makeTestAnalytics());
