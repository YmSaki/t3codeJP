import type { SpeechSynthesisRequest } from "@t3tools/contracts/readAloud";
import type { SpeechSynthesisPart } from "./CloudSpeech.ts";
import { engineWav, japaneseTiming } from "./japaneseSpeech.core.ts";
import { speechSentenceSpans, streamingMp3Encoder, isEncodableFormat } from "./synthesisAudio.ts";
export const engines = [
  { id: "aivis", name: "AivisSpeech", port: 10101 },
  { id: "voicevox", name: "VOICEVOX", port: 50021 },
] as const;
type Engine = (typeof engines)[number];

import { SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
const unavailable = () =>
  new SpeechSynthesisError({ provider: "local", reason: "engine-unavailable" });
const SpeakerList = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    styles: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        id: Schema.Int,
        type: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
function call(engine: Engine, path: string, post = false, body?: unknown) {
  const url = "http://127.0.0.1:" + engine.port + path;
  const request = post ? HttpClientRequest.post(url) : HttpClientRequest.get(url);
  return HttpClient.execute(
    body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
  ).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.mapError(unavailable),
  );
}
export const speakers = Effect.fn("JapaneseSpeech.speakers")(
  function* (engine: Engine) {
    const version = yield* (yield* call(engine, "/version")).json;
    if (typeof version !== "string" || !version) return yield* unavailable();
    const list = yield* HttpClientResponse.schemaBodyJson(SpeakerList)(
      yield* call(engine, "/speakers"),
    );
    const voiceNames: Record<string, string> = {};
    for (const speaker of list)
      for (const style of speaker.styles) {
        if (style.type && style.type !== "talk") continue;
        if (style.id < 0) return yield* unavailable();
        voiceNames[String(style.id)] = speaker.name + " / " + style.name;
      }
    return voiceNames;
  },
  Effect.timeout("2 seconds"),
  Effect.mapError(unavailable),
);
export const synthesizeJapanese = Effect.fn("JapaneseSpeech.synthesize")(function* (
  engine: Engine,
  request: SpeechSynthesisRequest,
  emit: (part: SpeechSynthesisPart) => void,
) {
  if (!Object.hasOwn(yield* speakers(engine), request.voice))
    return yield* new SpeechSynthesisError({ provider: "local", reason: "style-missing" });
  const speaker = "?speaker=" + encodeURIComponent(request.voice);
  let encoder: Awaited<ReturnType<typeof streamingMp3Encoder>> | undefined,
    rate = 0,
    channels = 0,
    offset = 0;
  for (const span of speechSentenceSpans(request.text)) {
    const query = yield* (yield* call(
      engine,
      "/audio_query" + speaker + "&text=" + encodeURIComponent(span.text),
      true,
    )).json.pipe(Effect.mapError(unavailable));
    if (!query || typeof query !== "object" || Array.isArray(query)) return yield* unavailable();
    const response = yield* call(engine, "/synthesis" + speaker, true, {
      ...query,
      speedScale: request.speed,
    });
    const bytes = yield* response.arrayBuffer.pipe(Effect.mapError(unavailable));
    const wav = yield* Effect.try({
      try: () => engineWav(new Uint8Array(bytes)),
      catch: unavailable,
    });
    if (
      !isEncodableFormat(wav.rate, wav.channels) ||
      (encoder && (rate !== wav.rate || channels !== wav.channels))
    )
      return yield* unavailable();
    rate = wav.rate;
    channels = wav.channels;
    encoder ??= yield* Effect.tryPromise({
      try: () => streamingMp3Encoder(rate, channels),
      catch: unavailable,
    });
    const { pcm, mp3 } = encoder.push(wav.data);
    emit({ words: japaneseTiming(span.text, query, pcm.length, rate, span.start, offset) });
    emit({ pcm, rate, startSeconds: offset, span });
    if (mp3.length) emit(mp3);
    offset += pcm.length / rate;
  }
  if (encoder) emit(encoder.flush());
});
