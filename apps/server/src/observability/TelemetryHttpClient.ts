import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";

// A 307 or 308 could send the payload and collector headers to an unchecked host.
export const telemetryHttpClient = Effect.map(HttpClient.HttpClient, (client) =>
  client.pipe(
    HttpClient.transformResponse(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  ),
);
