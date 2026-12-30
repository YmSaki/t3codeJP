import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

// A 307 or 308 could send the payload and collector headers to an unchecked host.
export const telemetryHttpClient = Effect.map(HttpClient.HttpClient, (client) =>
  client.pipe(
    HttpClient.transformResponse(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  ),
);
