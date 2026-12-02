/**
 * Chinese and English on the server (docs/i18n.md): the dictionaries in server/i18n/locales/<locale>/*.json, the
 * language of a request, errors with a stable code and words in that language, and the two pages (home and panel)
 * getting their dictionaries and the shared runtime (runtime.mjs) written into them.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  POTLUCK_DEFAULT_LOCALE, POTLUCK_I18N_ATTRIBUTES, POTLUCK_LOCALES, POTLUCK_LOCALE_SETTINGS,
  potluckLocale, potluckNegotiate, potluckTranslate,
} from './runtime.mjs'

export const LOCALES = POTLUCK_LOCALES
export const DEFAULT_LOCALE = POTLUCK_DEFAULT_LOCALE
/** What a person may choose: follow the browser, or one of the languages. */
export const LOCALE_SETTINGS = POTLUCK_LOCALE_SETTINGS
/** This browser's own choice, for whoever is not signed in (and kept in step with the account's at sign-in). */
export const LANG_COOKIE = 'potluck_lang'
/** The language a caller shows: our pages send the one they are in, the command line the one POTLUCK_LANG names. */
export const LANG_HEADER = 'X-Potluck-Lang'
export const LANG_COOKIE_MAX_AGE = 365 * 24 * 60 * 60
export const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/
export { potluckLocale as normalizeLocale }

// Paths from this file's own directory (a `new URL('./x', import.meta.url)` would be taken for a page asset by Vite).
const HERE = dirname(fileURLToPath(import.meta.url))
export const LOCALES_DIR = join(HERE, 'locales')
const PLURAL = /\.(zero|one|two|few|many|other)$/

/** The key prefix of a dictionary file: its name, a dash read as a dot (`auth.json` → `auth.`, `panel-a.json` → `panel.a.`). */
export const prefixOf = file => `${basename(file, '.json').replace(/-/g, '.')}.`

/** Nested objects are read as dotted keys, so `{ "a": { "b": "x" } }` and `{ "a.b": "x" }` say the same thing. */
export function flatten(value, path = '', out = {}) {
  for (const [key, inner] of Object.entries(value ?? {})) {
    const name = path ? `${path}.${key}` : key
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) flatten(inner, name, out)
    else out[name] = inner
  }
  return out
}

/**
 * Every dictionary of every language, merged per language, and the error codes they define: a key
 * `<prefix>error.<CODE>` (plural forms `.one`, `.other` allowed) is the words of error CODE. Read once, when the server
 * starts; a file that is not JSON stops the start (scripts/i18n-check.mjs says why before that).
 */
export function loadCatalog(dir = LOCALES_DIR) {
  const messages = Object.fromEntries(LOCALES.map(locale => [locale, {}]))
  const codes = new Map()
  for (const locale of LOCALES) {
    for (const file of readdirSync(join(dir, locale)).filter(name => name.endsWith('.json')).sort()) {
      const flat = flatten(JSON.parse(readFileSync(join(dir, locale, file), 'utf8')))
      Object.assign(messages[locale], flat)
      if (locale !== DEFAULT_LOCALE) continue
      const prefix = prefixOf(file)
      for (const key of Object.keys(flat)) {
        if (!key.startsWith(`${prefix}error.`)) continue
        const base = key.replace(PLURAL, ''), code = base.slice(`${prefix}error.`.length)
        if (ERROR_CODE.test(code) && !codes.has(code)) codes.set(code, base)
      }
    }
  }
  return { messages, codes }
}

const catalog = loadCatalog()
/** Both languages' strings, `{ 'zh-CN': { key: text }, en: { … } }`. */
export const messages = catalog.messages

/** The text of `key` in `locale` (any spelling of a supported language; anything else is English), placeholders filled. */
export const t = (locale, key, params) => potluckTranslate(catalog.messages, potluckLocale(locale) ?? DEFAULT_LOCALE, key, params)
export const hasKey = key => Object.prototype.hasOwnProperty.call(catalog.messages[DEFAULT_LOCALE], key) || Object.prototype.hasOwnProperty.call(catalog.messages[DEFAULT_LOCALE], `${key}.other`)

// ---- The language of a request ----

const headerOf = (req, name) => {
  const value = req?.get?.(name) ?? req?.headers?.[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}
function readCookie(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return null
}

/** `Accept-Language` as a list of tags, most wanted first (q=0 left out). */
export function parseAcceptLanguage(header) {
  return String(header ?? '').split(',').map((part, index) => {
    const [tag, ...rest] = part.trim().split(';')
    const q = rest.map(item => item.trim()).find(item => /^q=/i.test(item))
    const weight = q === undefined ? 1 : Number(q.slice(2))
    return { tag: tag.trim(), q: Number.isFinite(weight) ? weight : 0, index }
  }).filter(entry => entry.tag && entry.tag !== '*' && entry.q > 0).sort((a, b) => b.q - a.q || a.index - b.index).map(entry => entry.tag)
}
/** The first language of `Accept-Language` Potluck has (zh* is Chinese), or null when it has none of them. */
export const negotiateLocale = header => potluckNegotiate(parseAcceptLanguage(header))

/** This browser's own choice, from the `potluck_lang` cookie: 'zh-CN', 'en' or null. */
export const cookieLocale = req => {
  const value = readCookie(headerOf(req, 'cookie'), LANG_COOKIE)
  return LOCALES.includes(value) ? value : null
}
/** What the browser says it reads, or the default: what `auto` comes to. */
export const browserLocale = req => negotiateLocale(headerOf(req, 'accept-language')) ?? DEFAULT_LOCALE

/**
 * The language of a request, without knowing who sent it: `X-Potluck-Lang` (the caller says which language it shows),
 * then the `potluck_lang` cookie, then `Accept-Language`, then English. `source` says which one decided.
 */
export function requestLocale(req) {
  const header = potluckLocale(headerOf(req, LANG_HEADER))
  if (header) return { locale: header, source: 'header' }
  const cookie = cookieLocale(req)
  if (cookie) return { locale: cookie, source: 'cookie' }
  const browser = negotiateLocale(headerOf(req, 'accept-language'))
  if (browser) return { locale: browser, source: 'browser' }
  return { locale: DEFAULT_LOCALE, source: 'default' }
}

/** `req.locale` (and `req.localeSource`), worked out the first time it is asked for. */
export function localeOf(req) {
  if (!req) return DEFAULT_LOCALE
  if (!LOCALES.includes(req.locale)) {
    const found = requestLocale(req)
    req.locale = found.locale
    req.localeSource = found.source
  }
  return req.locale
}

/** A person's own choice: 'zh-CN', 'en', or null for "follow the browser". */
export const userLocale = user => LOCALES.includes(user?.locale) ? user.locale : null
/** The same as the setting a page shows: 'auto', 'zh-CN' or 'en'. */
export const userSetting = user => userLocale(user) ?? 'auto'
/**
 * The language a person's last visit came to (`seenLocale`: kept when they sign in or use the panel, docs/i18n.md),
 * 'zh-CN', 'en' or null when none was kept.
 */
export const seenLocale = user => LOCALES.includes(user?.seenLocale) ? user.seenLocale : null
/**
 * For work no request asks for (a reminder, a notice): the person's choice; for someone who follows the browser, the
 * language their last visit came to; otherwise the default.
 */
export const localeForUser = user => userLocale(user) ?? seenLocale(user) ?? DEFAULT_LOCALE

/**
 * Once a request is known to be someone's: their own choice wins over the cookie and the browser, but not over
 * `X-Potluck-Lang`, which says what the caller shows right now. Answers the request's language.
 */
export function adoptUserLocale(req, user) {
  localeOf(req)
  const own = userLocale(user)
  if (req && own && req.localeSource !== 'header') {
    req.locale = own
    req.localeSource = 'account'
  }
  return req ? req.locale : DEFAULT_LOCALE
}

/**
 * The language of a command line run on this machine: POTLUCK_LANG (`zh-CN`, `en`; `auto` or anything else means
 * no choice), then the system's (LC_ALL, LC_MESSAGES, LANG, then what the runtime reports), then English. The Skill's
 * command line (potluck.py) puts the person's own setting between POTLUCK_LANG and the system's.
 */
export function cliLocale(env = process.env) {
  return potluckLocale(env.POTLUCK_LANG) ?? potluckLocale(env.LC_ALL || env.LC_MESSAGES || env.LANG) ?? potluckLocale(Intl.DateTimeFormat().resolvedOptions().locale) ?? DEFAULT_LOCALE
}

/** Gives every request its `req.locale` and `req.localeSource`. */
export const i18nMiddleware = () => (req, _res, next) => { localeOf(req); next() }

/**
 * What the language endpoints answer: the setting, the language it comes to in this browser (`cookie` is the
 * browser's own choice, when it has one) and the languages there are.
 */
export function languageAnswer(req, setting, { cookie = null } = {}) {
  const value = LOCALE_SETTINGS.includes(setting) ? setting : 'auto'
  return { locale: value, resolved: LOCALES.includes(value) ? value : cookie ?? browserLocale(req), locales: [...LOCALES] }
}

const first = value => String(value ?? '').split(',')[0].trim().toLowerCase()
const secureRequest = req => req?.secure === true || first(headerOf(req, 'x-forwarded-proto')) === 'https' || String(process.env.POTLUCK_PUBLIC_URL ?? '').trim().startsWith('https:')
/** The `potluck_lang` cookie for a setting: a year for zh-CN or en; `auto` clears it. */
export function langCookie(req, setting) {
  const value = LOCALES.includes(setting) ? setting : ''
  return [`${LANG_COOKIE}=${value}`, 'Path=/', `Max-Age=${value ? LANG_COOKIE_MAX_AGE : 0}`, 'HttpOnly', 'SameSite=Lax', ...(secureRequest(req) ? ['Secure'] : [])].join('; ')
}
export const sendLangCookie = (req, res, setting) => res.append('Set-Cookie', langCookie(req, setting))

// ---- Errors ----

/** The dictionary key of an error code, or null when no dictionary defines it. */
export const errorKey = code => catalog.codes.get(code) ?? null
/** Every error code the dictionaries define, with its key. */
export const errorCodes = () => new Map(catalog.codes)

/**
 * An error a route answers with: the status, a stable `code` (UPPER_SNAKE, defined in a dictionary as
 * `<prefix>error.<CODE>`) and the params its words take. `message` is the English text, for logs and for a route that
 * does not localise yet; routes answer with `errorBody(req, error)`, which puts the words in the request's language.
 * `extra` is put on the error as it is (fields the answer carries besides `error` and `code`), except `key`: words of
 * their own for this one case, under a code clients already know (`appError('GROUP_INVALID', 400, { max }, { key:
 * 'groups.invalid.nameTooLong' })`), so that a code stays what it was while its messages become more precise.
 */
export function appError(code, status = 400, params, extra) {
  const { key: own, ...rest } = extra || {}
  const key = own ?? errorKey(code)
  const error = new Error(key ? t(DEFAULT_LOCALE, key, params) : code)
  return Object.assign(error, { statusCode: status, code, i18nKey: key, ...(params ? { params } : {}), ...rest })
}
export const isAppError = error => Boolean(error?.i18nKey)
/** An error's words in `locale`: an appError's own words; any other error keeps the message it was made with. */
export const errorMessage = (error, locale) => error?.i18nKey ? t(locale, error.i18nKey, error.params) : String(error?.message ?? '')
/** The code a client may act on: an UPPER_SNAKE code, but not the catch-all PROJECT_ERROR. */
export const publicCode = error => typeof error?.code === 'string' && ERROR_CODE.test(error.code) && error.code !== 'PROJECT_ERROR' ? error.code : null

/**
 * The body of an error answer, in the request's language: `{ error, code }`. An error without a status (something
 * unexpected) answers as `fallback` (a code; REQUEST_INVALID by default) and says nothing more about what happened.
 */
export function errorBody(req, error, { fallback = 'REQUEST_INVALID' } = {}) {
  const locale = localeOf(req)
  if (!error?.statusCode) return { error: t(locale, errorKey(fallback) ?? fallback), code: fallback }
  const code = publicCode(error)
  return { error: errorMessage(error, locale), ...(code ? { code } : {}) }
}

// ---- Pages ----

/** JSON inside a <script> block: nothing in it may close the block or open a comment. */
export const scriptJson = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const unescapeHtml = value => String(value).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** Both languages' strings of the namespaces a page uses (`['common', 'home']`: every key under `common.` or `home.`). */
export function pageMessages(namespaces) {
  const prefixes = namespaces.map(name => `${name}.`)
  const pick = dict => Object.fromEntries(Object.entries(dict).filter(([key]) => prefixes.some(prefix => key.startsWith(prefix))))
  return Object.fromEntries(LOCALES.map(locale => [locale, pick(catalog.messages[locale])]))
}

const TAGS = /<(script|style)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<([a-zA-Z][\w:-]*)(\s[^<>]*)?>([^<]*)/g
/**
 * The page as it first shows, in `locale`: every node marked `data-i18n="key"` gets its text, every
 * `data-i18n-title` (and aria-label, placeholder, alt, content) its attribute; `data-i18n-params` (JSON) fills
 * placeholders. Scripts and styles are left alone. A marked node holds text only, as the runtime's apply() fills it
 * the same way when the page changes language (src/i18n.test.mjs checks both agree).
 */
export function renderMarks(html, locale) {
  return html.replace(TAGS, (whole, raw, tag, attrs = '', text = '') => {
    if (raw !== undefined || !tag || !attrs.includes('data-i18n')) return whole
    const selfClosing = /\/\s*$/.test(attrs)
    let rest = attrs.replace(/\s*\/\s*$/, '')
    const read = name => { const found = new RegExp(`\\s${name}="([^"]*)"`).exec(rest); return found ? unescapeHtml(found[1]) : null }
    let params
    const given = read('data-i18n-params')
    if (given) try { params = JSON.parse(given) } catch { params = undefined }
    for (const name of POTLUCK_I18N_ATTRIBUTES) {
      const key = read(`data-i18n-${name}`)
      if (!key) continue
      const value = escapeHtml(t(locale, key, params)), existing = new RegExp(`(\\s${name}=")[^"]*(")`)
      rest = existing.test(rest) ? rest.replace(existing, (_, open, close) => open + value + close) : `${rest} ${name}="${value}"`
    }
    const key = read('data-i18n')
    return `<${tag}${rest}${selfClosing ? ' /' : ''}>${key ? escapeHtml(t(locale, key, params)) : text}`
  })
}

// The runtime as the pages get it: this module's own runtime.mjs, its `export`s dropped, run once in the page's script.
const RUNTIME_SOURCE = readFileSync(join(HERE, 'runtime.mjs'), 'utf8').replace(/^export /gm, '')
export const runtimeScript = () => `(() => {\n${RUNTIME_SOURCE}\nreturn createPotluckI18n(JSON.parse(document.getElementById('potluck-i18n').textContent))\n})()`

/**
 * What a page template gets for one language, the same for every visitor (and kept): `<html lang>`, the marked
 * nodes filled, and the runtime in place of `__I18N_RUNTIME__`. The language's own data comes with `pageData`.
 * In a page: `<script type="application/json" id="potluck-i18n">__I18N_DATA__</script>` in the head (no nonce: it
 * is data, never run) and `const I18N = __I18N_RUNTIME__` at the top of the page's script.
 */
export function localizeTemplate(html, locale) {
  return renderMarks(html, locale)
    .replace(/<html lang="[^"]*"/, `<html lang="${locale}"`)
    .replace('__I18N_RUNTIME__', () => runtimeScript())
}

/** The data a page embeds in place of `__I18N_DATA__`: its language, the person's setting and both languages' strings. */
export function pageData({ locale, setting = 'auto', namespaces }) {
  return scriptJson({ locale: potluckLocale(locale) ?? DEFAULT_LOCALE, setting: LOCALE_SETTINGS.includes(setting) ? setting : 'auto', messages: pageMessages(namespaces) })
}

/** A template made ready per language once, with the data put in for each visitor. */
export function createPageLocalizer(template, namespaces) {
  const ready = new Map()
  const messagesJson = scriptJson(pageMessages(namespaces))
  return {
    /** The page for this language and setting; placeholders the page has of its own (__NONCE__ …) are left to the caller. */
    async render(locale, setting = 'auto') {
      const lang = potluckLocale(locale) ?? DEFAULT_LOCALE
      if (!ready.has(lang)) ready.set(lang, localizeTemplate(await template(), lang))
      const data = `{"locale":${JSON.stringify(lang)},"setting":${JSON.stringify(LOCALE_SETTINGS.includes(setting) ? setting : 'auto')},"messages":${messagesJson}}`
      return ready.get(lang).replace('__I18N_DATA__', () => data)
    },
    /** Changes whenever the strings or the runtime change: part of the panel's release fingerprint. */
    fingerprint: () => messagesJson + RUNTIME_SOURCE,
  }
}
