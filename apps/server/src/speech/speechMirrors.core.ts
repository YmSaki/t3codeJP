export function speechMirrors(env: Readonly<Record<string, string | undefined>>) {
  const runtime = env.T3CODEJP_SPEECH_RUNTIME_BASE_URL,
    model = env.T3CODEJP_SPEECH_MODEL_BASE_URL;
  if (runtime === undefined && model === undefined) return undefined;
  function base(value: string | undefined) {
    if (!value || !/^https:\/\//i.test(value) || /[?#%\\\s]/.test(value))
      throw Error("Invalid speech mirror");
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      /pingdotgg|t3\.codes|huggingface\.co|yashsingh1/i.test(url.href)
    )
      throw Error("Forbidden speech mirror");
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.href;
  }
  return { runtime: base(runtime), model: base(model) };
}
