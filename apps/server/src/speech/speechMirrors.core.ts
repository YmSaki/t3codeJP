export function speechMirrors(env: Readonly<Record<string, string | undefined>>) {
  const runtime = env.T3CODEJP_SPEECH_RUNTIME_BASE_URL,
    model = env.T3CODEJP_SPEECH_MODEL_BASE_URL;
  if (runtime === undefined && model === undefined) return undefined;
  function base(value: string | undefined) {
    if (!value || /[?#%\\\s\p{Cc}]/u.test(value)) throw Error("Invalid speech mirror");
    // URL parsing repairs missing hosts and discards empty credentials and ports.
    const authority = /^https:\/\/([^/@:]+)(?::([0-9]+))?(?:\/|$)/i.exec(value);
    if (!authority || (authority[2] !== undefined && Number(authority[2]) === 0))
      throw Error("Invalid speech mirror");
    const url = new URL(value);
    // The URL parser canonicalizes alternate IPv4 spellings (including 127.1).
    const labels = url.hostname.split(".");
    if (
      labels.length < 2 ||
      url.hostname.length > 253 ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      /\.\d+$/.test(url.hostname)
    )
      throw Error("Invalid speech mirror");
    if (/pingdotgg|t3\.codes|huggingface\.co|yashsingh1/i.test(url.href))
      throw Error("Forbidden speech mirror");
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.href;
  }
  return { runtime: base(runtime), model: base(model) };
}
