import { DEFAULT_LOCALE, hasKey, normalizeLocale, t } from './i18n/index.mjs'
import { say, words } from './system-events.mjs'

// Alerts go to a channel, not to a person: they are said in the deployment's language (POTLUCK_ALERT_LANG, `locale`
// below), with their words in health.json. Times are Beijing time, as the alerts have always given them.
const TIME_FORMATS = { 'zh-CN': { hour12: false }, en: { dateStyle: 'medium', timeStyle: 'long' } }
const shanghai = (ms, locale) => new Date(ms).toLocaleString(locale, { timeZone: 'Asia/Shanghai', ...(TIME_FORMATS[locale] ?? TIME_FORMATS.en) })
// Addresses and keys are never said; what stands in for them is in `locale`.
const clean = (value, limit, locale) => String(value ?? '').replace(/https?:\/\/\S+/g, () => t(locale, 'health.alert.url'))
  .replace(/\b(?:sk|zyu|Bearer)[-_ ][\w.-]+/g, () => t(locale, 'health.alert.key')).replace(/\s+/g, ' ').trim().slice(0, limit)
// The log line keeps the words it always had.
const LOG_WORDS = 'zh-CN'
const duration = (ms, locale) => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes < 60 ? t(locale, 'health.duration.minutes', { count: minutes })
    : say(locale, 'health.duration.hours', { count: Math.floor(minutes / 60), minutes: words('health.duration.minutes', { count: minutes % 60 }) })
}

export function validAlertWebhook(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch { return false }
}

/**
 * Sends plain-text alerts to the configured webhook; alerting never throws into the code being watched. `locale`: the
 * language they are said in (POTLUCK_ALERT_LANG; anything else is English), as `alerts.locale` for whatever else says
 * things in the same channel (activity-notices.mjs, the health checks' names in application.mjs).
 */
export function createAlerts({ webhookUrl, environment = 'production', locale, fetchFn = fetch, now = Date.now, cooldownMs = 3_600_000, log = console.error } = {}) {
  const enabled = validAlertWebhook(webhookUrl)
  const lang = normalizeLocale(locale) ?? DEFAULT_LOCALE
  const lastSent = new Map()
  async function send(text) {
    if (!enabled) return false
    try {
      const response = await fetchFn(webhookUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000),
      })
      if (response.ok) return true
      log(`Alert webhook rejected: ${response.status}`)
    } catch (error) { log(`Alert webhook unavailable: ${clean(error.message, 120, LOG_WORDS)}`) }
    return false
  }
  // A title of the caller's own: a dictionary key or words(key, params) (said in this channel's language), or text,
  // used as it is.
  const titleOf = title => title && typeof title === 'object' && typeof title.key === 'string' ? say(lang, title.key, title.params)
    : typeof title === 'string' && hasKey(title) ? t(lang, title) : String(title ?? '')
  return {
    enabled,
    environment,
    locale: lang,
    send,
    /** One-off problems such as a failed background job; the same key stays quiet during the cooldown. */
    async report(key, title, detail) {
      const at = now()
      if (at - (lastSent.get(key) ?? -Infinity) < cooldownMs) return false
      lastSent.set(key, at)
      return send(t(lang, 'health.alert.report', { env: environment, title: titleOf(title), time: shanghai(at, lang), detail: clean(detail, 300, lang) }))
    },
  }
}

/**
 * Alerts after consecutive failures, reminds while it lasts and reports the recovery, so one blip stays silent. A
 * check's `name` and `impact` are said as they are given (in the channel's language: application.mjs makes them so).
 */
export function createHealthWatch({ alerts, checks, now = Date.now, failAfter = 3, remindEveryMs = 3_600_000, timeoutMs = 30_000 }) {
  const states = new Map(checks.map(check => [check.name, { failures: 0, startedAt: null, alertedAt: null, lastError: '' }]))
  const lang = () => normalizeLocale(alerts?.locale) ?? DEFAULT_LOCALE
  let ticks = 0, running = false
  const attempt = async check => {
    let timer
    try {
      await Promise.race([check.run(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(t(lang(), 'health.watch.timeout', { count: timeoutMs / 1000 }))), timeoutMs) })])
    } finally { clearTimeout(timer) }
  }
  async function inspect(check) {
    const state = states.get(check.name), at = now(), locale = lang(), env = alerts.environment
    try {
      await attempt(check)
      if (state.alertedAt !== null) {
        await alerts.send([t(locale, 'health.watch.recovered', { env, name: check.name }), t(locale, 'health.watch.time', { time: shanghai(at, locale) }),
          t(locale, 'health.watch.lasted', { duration: duration(at - state.startedAt, locale) })].join('\n'))
      }
      states.set(check.name, { failures: 0, startedAt: null, alertedAt: null, lastError: '' })
    } catch (error) {
      state.failures += 1
      state.startedAt ??= at
      state.lastError = clean(error?.message ?? error, 300, locale)
      const due = state.alertedAt === null ? state.failures >= (check.failAfter ?? failAfter) : at - state.alertedAt >= remindEveryMs
      if (!due) return
      const first = state.alertedAt === null
      state.alertedAt = at
      await alerts.send([
        t(locale, first ? 'health.watch.failing' : 'health.watch.stillFailing', { env, name: check.name }),
        t(locale, 'health.watch.since', { time: shanghai(state.startedAt, locale), count: state.failures }),
        t(locale, 'health.watch.error', { error: state.lastError }),
        ...(check.impact ? [t(locale, 'health.watch.impact', { impact: check.impact })] : []),
      ].join('\n'))
    }
  }
  return {
    states,
    async tick() {
      if (running) return
      running = true
      const round = ticks++
      try { await Promise.all(checks.filter(check => round % (check.everyTicks ?? 1) === 0).map(inspect)) } finally { running = false }
    },
  }
}
