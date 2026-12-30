import type { SpeechSynthesisWord } from "@t3tools/contracts/readAloud";
export function japaneseTiming(
  text: string,
  query: unknown,
  frames: number,
  rate: number,
  start: number,
  offset: number,
): SpeechSynthesisWord[] {
  const duration = frames / rate;
  const fallback = [
    {
      start,
      end: start + text.length,
      startSeconds: offset,
      endSeconds: offset + duration,
      estimated: true,
    },
  ];
  if (
    !query ||
    typeof query !== "object" ||
    !("accent_phrases" in query) ||
    !Array.isArray(query.accent_phrases)
  )
    return fallback;
  const parts: { text: string; length: number }[] = [];
  for (const phrase of query.accent_phrases) {
    if (!Array.isArray(phrase?.moras)) return fallback;
    for (const mora of phrase.moras) {
      const v = mora?.vowel_length,
        c = mora?.consonant === null && mora.consonant_length === null ? 0 : mora?.consonant_length;
      if (
        !Number.isFinite(v) ||
        v <= 0 ||
        !Number.isFinite(c) ||
        c < 0 ||
        (c === 0 && mora.consonant_length !== null) ||
        typeof mora.text !== "string" ||
        !mora.text
      )
        return fallback;
      parts.push({ text: mora.text, length: v + c });
    }
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  if (!Number.isFinite(total) || total <= 0 || parts.map((p) => p.text).join("") !== text)
    return fallback;
  let t = 0;
  return parts.map((p) => {
    const a = start,
      b = t;
    start += p.text.length;
    t += p.length;
    return {
      start: a,
      end: start,
      startSeconds: offset + (duration * b) / total,
      endSeconds: offset + (duration * t) / total,
    };
  });
}
export function engineWav(bytes: Uint8Array) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const id = (i: number) => String.fromCharCode(...bytes.subarray(i, i + 4));
  const invalid = () => new Error("Invalid PCM WAV");
  if (
    bytes.length < 12 ||
    id(0) !== "RIFF" ||
    id(8) !== "WAVE" ||
    v.getUint32(4, true) !== bytes.length - 8
  )
    throw invalid();
  let rate = 0,
    channels = 0;
  for (let i = 12; i + 8 <= bytes.length;) {
    const size = v.getUint32(i + 4, true),
      a = i + 8;
    if (a + size > bytes.length) throw invalid();
    if (id(i) === "fmt ") {
      if (size < 16 || v.getUint16(a, true) !== 1 || v.getUint16(a + 14, true) !== 16)
        throw invalid();
      channels = v.getUint16(a + 2, true);
      rate = v.getUint32(a + 4, true);
      if (
        (channels !== 1 && channels !== 2) ||
        !rate ||
        v.getUint16(a + 12, true) !== channels * 2 ||
        v.getUint32(a + 8, true) !== rate * channels * 2
      )
        throw invalid();
    } else if (id(i) === "data") {
      if (!rate || !size || size % (channels * 2)) throw invalid();
      return { rate, channels, data: bytes.subarray(a, a + size) };
    }
    i = a + size + (size & 1);
  }
  throw invalid();
}
