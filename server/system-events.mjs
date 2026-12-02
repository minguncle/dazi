/**
 * What the server itself says and keeps for later (a group's system record, a direct notice, a reminder, a goal's
 * progress note) is stored as what happened, not as a sentence: an event `{ type, params }`, put into words when it is
 * read, in the reader's language (docs/i18n.md, "System events and stored text").
 *
 * - `type` is the dictionary key of its words, `<namespace>.event.<name>` (`groups.event.dissolved`): a stable name
 *   programs may compare, which the consistency check finds in the code like any other key.
 * - `params` are what fills the words. A value is used as it is (a name, a title, a number: what people wrote is never
 *   translated), or is words of its own: `words(key, params)` is put into words in the same language, `list([...])`
 *   is joined the language's way (甲、乙和丙 / A, B, and C; `list(items, 'or')` for "or", `'names'` for 甲、乙、丙 / A, B, and C).
 * - The record keeps a body as well, the words in the language of whoever caused it (or the default), for anything
 *   that reads the body as it is; readers that know the person reading render the event instead (`readBody`).
 * - A record from before, with only its body, is shown as it was: nothing tries to translate it.
 */
import { DEFAULT_LOCALE, adoptUserLocale, hasKey, localeForUser, localeOf, messages, normalizeLocale, requestLocale, seenLocale, t, userLocale } from './i18n/index.mjs'
import { createPotluckI18n } from './i18n/runtime.mjs'

/**
 * Keeps the language this visit (a sign-in, the panel) came to, so that what is later sent to the person with no
 * request (a reminder, a notice) is in that language when they follow the browser: what the caller said it shows
 * (X-Potluck-Lang), else the browser's cookie or Accept-Language. A request that says nothing about language changes
 * nothing. Written only when it changed; never waited for, never fails the visit.
 */
export function noteVisitLocale(identity, user, req) {
  if (typeof identity?.noteSeenLocale !== 'function' || !user?.id) return
  const { locale, source } = requestLocale(req)
  if (source === 'default' || user.seenLocale === locale) return
  Promise.resolve().then(() => identity.noteSeenLocale(user.id, locale)).catch(() => {})
}

/** An event as it is stored: `{ type, params }`. */
export const systemEvent = (type, params = {}) => ({ type, params })
/** A param that is words of its own: a key and its params, put into words in the reader's language. */
export const words = (key, params) => (params ? { key, params } : { key })
/**
 * A param that is a list, joined the reader's way: 'and' (the default, 甲、乙和丙 / A, B, and C), 'or', 'names' (a
 * row of names the way Potluck has always written one in Chinese, 甲、乙、丙, and A, B, and C in English), or 'join':
 * the items one after another as they are, for lines of a number not known before (each item's words bring their own
 * line break or separator).
 */
const LIST_TYPES = ['or', 'names', 'join']
export const list = (items, type = 'and') => ({ list: [...(items ?? [])].map(item => (item && typeof item === 'object' ? item : String(item ?? ''))), ...(LIST_TYPES.includes(type) ? { type } : {}) })
const LIST_FORMATS = { or: () => ({ type: 'disjunction' }), names: locale => (locale === 'zh-CN' ? { style: 'narrow' } : undefined) }

const formatters = new Map()
/** `fmt` (runtime.mjs) for a language: dates, times, numbers and lists the way the pages write them. */
export function formatFor(locale) {
  const lang = normalizeLocale(locale) ?? DEFAULT_LOCALE
  if (!formatters.has(lang)) formatters.set(lang, createPotluckI18n({ locale: lang, messages }, { document: null }).fmt)
  return formatters.get(lang)
}

/** Whether a stored value is an event this server can put into words. */
export const isEvent = value => Boolean(value) && typeof value === 'object' && typeof value.type === 'string' && hasKey(value.type)

function fill(locale, value, depth) {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object') return value
  if (depth > 4) return ''
  if (Array.isArray(value.list)) {
    const items = value.list.map(item => String(fill(locale, item, depth + 1) ?? ''))
    if (value.type === 'join') return items.join('')
    return formatFor(locale).list(items, LIST_FORMATS[value.type]?.(normalizeLocale(locale) ?? DEFAULT_LOCALE))
  }
  if (typeof value.key === 'string') return t(locale, value.key, fillAll(locale, value.params, depth + 1))
  return String(value)
}
function fillAll(locale, params, depth = 0) {
  if (!params || typeof params !== 'object') return params
  return Object.fromEntries(Object.entries(params).map(([name, value]) => [name, fill(locale, value, depth)]))
}

/** The words of an event in `locale` (any spelling of a supported language; anything else is English), or null. */
export function renderEvent(locale, value) {
  if (!isEvent(value)) return null
  return t(locale, value.type, fillAll(locale, value.params))
}
/** Words that may hold `words(...)` and `list(...)` params, the same way an event's do: for a notice made and sent now. */
export const say = (locale, key, params) => t(locale, key, fillAll(locale, params))

/** A stored record's words for this reader: its event in their language when it has one, otherwise its body as it was. */
export const readBody = (locale, value, body) => (isEvent(value) ? renderEvent(locale, value) : body)

/**
 * The language to speak to `who` in: a request's principal after the route has worked it out (`withRequestLocale`),
 * otherwise a person or principal as stored, by their own choice, else the language their last visit came to, else
 * English (localeForUser).
 */
export const readerLocale = who => localeForUser(who)

/**
 * What a principal carries of its person's language: `locale`, their own choice (or, given `now`, the language the
 * request came to, which already includes it), and `seenLocale`, the language their last visit came to. The same
 * fields a user object has, so readerLocale and adoptUserLocale read a principal like a person.
 */
export function personLanguage(user, now = null) {
  const locale = normalizeLocale(now) ?? userLocale(user), seen = seenLocale(user)
  return { ...(locale ? { locale } : {}), ...(seen ? { seenLocale: seen } : {}) }
}

/**
 * A request's principal with the language to speak to it in for this request (`locale`): what the caller shows
 * (X-Potluck-Lang), else the person's own choice, else the browser's, else English. For the route wrappers, so that
 * what they hand on renders system events, notices and instructions in the reader's language.
 */
export function withRequestLocale(me, req) {
  if (!me || typeof me !== 'object') return me
  adoptUserLocale(req, me)
  return { ...me, locale: localeOf(req) }
}
