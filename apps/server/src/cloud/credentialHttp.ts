import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

// A credential's authority binding covers its first destination only. Never forward it on redirect.
export const withoutCredentialRedirects = Effect.provideService(FetchHttpClient.RequestInit, {
  redirect: "error",
});
