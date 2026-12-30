import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { engineWav, japaneseTiming } from "./japaneseSpeech.core.ts";
import { engines, synthesizeJapanese } from "./japaneseSpeech.ts";
import { speechMirrors } from "./speechMirrors.core.ts";
import type { SpeechSynthesisPart } from "./CloudSpeech.ts";

it("requires a complete pair of fork mirrors", () => {
  expect(speechMirrors({})).toBeUndefined();
  const runtime = { T3CODEJP_SPEECH_RUNTIME_BASE_URL: "https://fork.example/releases" };
  expect(() => speechMirrors(runtime)).toThrow();
  for (const url of [
    "",
    "bad",
    "http://example.com",
    "https:///models",
    "https://@example.org",
    "https://user@example.org/models",
    "https://example.org:",
    "https://models",
    "https://models.",
    "https://127.0.0.1",
    "https://127.1",
    "https://0x7f000001",
    "https://[::1]:8443",
    "https://example.org:0",
    "https://bad..example.org",
    "https://github.com/pingdotgg/a",
    "https://t3.codes",
    "https://huggingface.co/audio-cpp",
    "https://github.com/yashsingh1/mms-forced-aligner",
    "https://u:p@fork.example",
    "https://fork.example/?a",
  ])
    expect(() => speechMirrors({ ...runtime, T3CODEJP_SPEECH_MODEL_BASE_URL: url }), url).toThrow();
  expect(
    speechMirrors({
      ...runtime,
      T3CODEJP_SPEECH_MODEL_BASE_URL: "https://fork.example:8443/models",
    }),
  ).toEqual({
    runtime: "https://fork.example/releases/",
    model: "https://fork.example:8443/models/",
  });
});
const query = (length: unknown) => ({
  accent_phrases: [
    { moras: ["ア", "イ"].map((text) => ({ text, consonant_length: length, vowel_length: 0.1 })) },
  ],
});
it("falls back to actual PCM duration for absent, zero and non-finite mora data", () => {
  for (const value of [0, undefined, NaN, Infinity, -1])
    expect(japaneseTiming("アイ", query(value), 24000, 24000, 3, 2)).toEqual([
      { start: 3, end: 5, startSeconds: 2, endSeconds: 3, estimated: true },
    ]);
  expect(japaneseTiming("アイ", query(0.1), 24000, 24000, 3, 2)).toEqual([
    { start: 3, end: 4, startSeconds: 2, endSeconds: 2.5 },
    { start: 4, end: 5, startSeconds: 2.5, endSeconds: 3 },
  ]);
});
function wav() {
  const bytes = new Uint8Array(54 + 4800),
    v = new DataView(bytes.buffer);
  for (const [i, id] of [
    [0, "RIFF"],
    [8, "WAVE"],
    [12, "JUNK"],
    [22, "fmt "],
    [46, "data"],
  ] as const)
    bytes.set(new TextEncoder().encode(id), i);
  v.setUint32(4, bytes.length - 8, true);
  v.setUint32(16, 1, true);
  v.setUint32(26, 16, true);
  v.setUint16(30, 1, true);
  v.setUint16(32, 1, true);
  v.setUint32(34, 24000, true);
  v.setUint32(38, 48000, true);
  v.setUint16(42, 2, true);
  v.setUint16(44, 16, true);
  v.setUint32(50, 4800, true);
  return bytes;
}
it("walks padded chunks and rejects malformed WAV", () => {
  expect(engineWav(wav()).data.length).toBe(4800);
  for (const i of [0, 4, 8, 30, 44, 50]) {
    const bytes = wav();
    bytes[i] = 255;
    expect(() => engineWav(bytes)).toThrow();
  }
});
const request = { model: "aivis", voice: "77", speed: 1, language: "ja", text: "アイ\nアイ" };
it.effect(
  "uses only the selected loopback engine and style, streaming MP3 with chunk offsets",
  () =>
    Effect.gen(function* () {
      for (const engine of engines) {
        const parts: SpeechSynthesisPart[] = [];
        const urls: string[] = [];
        const http = HttpClient.make((req) =>
          Effect.gen(function* () {
            expect(
              Option.getOrThrow(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).redirect,
            ).toBe("error");
            const url = new URL(req.url);
            urls.push(url.pathname);
            expect(url.origin).toBe("http://127.0.0.1:" + engine.port);
            if (req.method === "POST") expect(url.searchParams.get("speaker")).toBe("77");
            const response =
              url.pathname === "/version"
                ? Response.json("1")
                : url.pathname === "/speakers"
                  ? Response.json([{ name: "speaker", styles: [{ id: 77, name: "style" }] }])
                  : url.pathname === "/audio_query"
                    ? Response.json(query(engine.id === "aivis" ? 0 : 0.1))
                    : new Response(wav());
            return HttpClientResponse.fromWeb(req, response);
          }),
        );
        yield* synthesizeJapanese(engine, request, (p) => parts.push(p)).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );
        expect(urls).toEqual([
          "/version",
          "/speakers",
          "/audio_query",
          "/synthesis",
          "/audio_query",
          "/synthesis",
        ]);
        expect(parts.some((p) => p instanceof Uint8Array && p.length > 0)).toBe(true);
        expect(parts.flatMap((p) => ("words" in p ? p.words : [])).at(-1)?.endSeconds).toBe(0.2);
      }
    }),
);
it.effect("fails without fallback on unavailable engine or missing style and interrupts HTTP", () =>
  Effect.gen(function* () {
    for (const status of [503, 302, 200]) {
      const http = HttpClient.make((req) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            Response.json(req.url.endsWith("/version") ? "1" : [], { status }),
          ),
        ),
      );
      const error = yield* synthesizeJapanese(engines[0], request, () => {}).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.flip,
      );
      expect(error.reason).toBe(status === 200 ? "style-missing" : "engine-unavailable");
    }
    const started = yield* Deferred.make<void>(),
      stopped = yield* Deferred.make<void>();
    const http = HttpClient.make(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      ),
    );
    const fiber = yield* synthesizeJapanese(engines[0], request, () => {}).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    yield* Deferred.await(stopped);
  }),
);
