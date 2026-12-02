import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'

/**
 * Sends OpenViking evidence to an OpenAI-compatible chat-completions endpoint. `locale`: the language of whoever asks,
 * which the model is told in (its answer is read by them) and the fallback answer is said in.
 */
export async function answerWithModel(config, messages, searchResult, { locale = DEFAULT_LOCALE } = {}) {
  if (!config.modelProxyUrl || !config.modelApiKey || !config.modelName) throw appError('VIKING_MODEL_DISABLED', 503)
  const resources = searchResult.resources ?? []
  const evidence = resources.slice(0, 8).map((item) => t(locale, 'viking.chat.evidence', { uri: item.uri, abstract: item.abstract ?? item.content ?? '' })).join('\n\n')
  // Accept either an OpenAI-compatible /v1 base URL or a bare proxy origin.
  const baseUrl = config.modelProxyUrl.replace(/\/$/, '')
  const url = `${baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`}/chat/completions`
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.modelApiKey}` }, body: JSON.stringify({ model: config.modelName, temperature: 0.2, messages: [{ role: 'system', content: t(locale, 'viking.chat.prompt', { evidence: evidence || t(locale, 'viking.chat.noEvidence') }) }, ...messages] }) })
  const rawBody = await response.text()
  let data
  try { data = JSON.parse(rawBody) } catch {
    // Proxies often return an HTML login or 404 page when the API base path is wrong.
    throw appError('VIKING_MODEL_NOT_JSON', 400, { status: response.status })
  }
  // What the model service itself says is passed on as it said it.
  if (!response.ok) throw data.error?.message ? Object.assign(new Error(String(data.error.message)), { code: 'VIKING_MODEL_FAILED' }) : appError('VIKING_MODEL_FAILED')
  return { answer: data.choices?.[0]?.message?.content || t(locale, 'viking.chat.noAnswer'), sources: resources.map((item) => item.uri) }
}
