/**
 * Potluck's strings and formatting: the part the server and the pages share (docs/i18n.md).
 *
 * The server imports this module (server/i18n/index.mjs). The home page and the panel run the very same code: when
 * the server sends a page it writes this file into the page's script, with the `export` keywords dropped. So
 * everything here stays self-contained: no imports, nothing but the standard Intl and DOM objects, and every
 * declaration at the top level of this file.
 */
export const POTLUCK_LOCALES = Object.freeze(['zh-CN', 'en'])
export const POTLUCK_DEFAULT_LOCALE = 'en'
export const POTLUCK_LOCALE_SETTINGS = Object.freeze(['auto', 'zh-CN', 'en'])
/** The attributes a static node may have translated, each marked `data-i18n-<attribute>="key"`. */
export const POTLUCK_I18N_ATTRIBUTES = Object.freeze(['title', 'aria-label', 'placeholder', 'alt', 'content'])

/** A language tag as Potluck knows it: zh, zh-CN, zh-Hans, zh_TW… → 'zh-CN'; en, en-US… → 'en'; anything else → null. */
export function potluckLocale(value) {
  const tag = String(value ?? '').trim().replace(/_/g, '-').toLowerCase()
  if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN'
  if (tag === 'en' || tag.startsWith('en-')) return 'en'
  return null
}

/** The first supported language of a list in order of preference (a browser's `navigator.languages`), or null. */
export function potluckNegotiate(tags) {
  for (const tag of Array.isArray(tags) ? tags : []) {
    const locale = potluckLocale(tag)
    if (locale) return locale
  }
  return null
}

const POTLUCK_PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const potluckPluralRules = new Map()
/** The plural category of `count` in `locale`: 'one' or 'other' for English, always 'other' for Chinese. */
export function potluckPlural(locale, count) {
  if (!potluckPluralRules.has(locale)) {
    let rules = null
    try { rules = new Intl.PluralRules(locale) } catch { /* the plain English rule below */ }
    potluckPluralRules.set(locale, rules)
  }
  const rules = potluckPluralRules.get(locale)
  return rules ? rules.select(count) : (count === 1 ? 'one' : 'other')
}

/**
 * The text of `key` in `locale`, with its `{name}` placeholders filled from `params`. `messages` is
 * `{ 'zh-CN': { key: text }, en: { key: text } }`. A number `params.count` picks the plural form where the key has
 * them (`key.one`, `key.other`). A key the locale lacks is looked up in English; a key nobody has comes back as the
 * key itself, so a missing string shows as its name and never as nothing. Placeholders without a value stay as written.
 */
export function potluckTranslate(messages, locale, key, params) {
  const own = (dict, name) => Boolean(dict) && Object.prototype.hasOwnProperty.call(dict, name)
  const find = lang => {
    const dict = messages?.[lang]
    if (!dict) return undefined
    if (params && typeof params.count === 'number' && own(dict, `${key}.other`)) {
      const form = `${key}.${potluckPlural(lang, params.count)}`
      return own(dict, form) ? dict[form] : dict[`${key}.other`]
    }
    if (own(dict, key)) return dict[key]
    return own(dict, `${key}.other`) ? dict[`${key}.other`] : undefined
  }
  let text = find(locale)
  if (typeof text !== 'string' && locale !== POTLUCK_DEFAULT_LOCALE) text = find(POTLUCK_DEFAULT_LOCALE)
  if (typeof text !== 'string') return key
  if (!params) return text
  return text.replace(POTLUCK_PLACEHOLDER, (whole, name) => Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null ? String(params[name]) : whole)
}

/**
 * The strings and formatting of one page (or, on the server, of one language). `data` is what the server embeds in
 * the page: `{ locale, setting, messages }`, `locale` the language the page is shown in, `setting` the person's own
 * choice (`auto`, `zh-CN` or `en`), `messages` both languages' strings. `document` is where static nodes are marked
 * (none on the server).
 *
 * Returned: `t(key, params)`, `tl(locale, key, params)` (the same in a given language), `has(key)`, `locale` and
 * `setting`, `setLocale(locale, { setting })` (switches the page: `<html lang>`, every marked node, then whoever
 * listens with `onChange(fn)`), `apply(root)` (fills the marked nodes under `root`) and `fmt`, the formatting helpers,
 * which always follow the current language.
 */
export function createPotluckI18n(data, { document: doc = typeof document === 'undefined' ? null : document } = {}) {
  const messages = data && typeof data.messages === 'object' && data.messages ? data.messages : {}
  let locale = potluckLocale(data?.locale) || POTLUCK_DEFAULT_LOCALE
  let setting = POTLUCK_LOCALE_SETTINGS.includes(data?.setting) ? data.setting : 'auto'
  const listeners = new Set()
  const t = (key, params) => potluckTranslate(messages, locale, key, params)
  // The words of key in a given language (any spelling of one; anything else is the page's), for what may have been
  // written in either: a name the server gave before the page changed language.
  const tl = (lang, key, params) => potluckTranslate(messages, potluckLocale(lang) || locale, key, params)
  const has = key => potluckTranslate(messages, locale, key) !== key
  // The few patterns the helpers below put words in: from `common`, with a plain fallback where a page has no `common`.
  const say = (key, params, fallback) => has(key) ? t(key, params) : fallback

  // Intl objects are made once per language and options.
  const made = new Map()
  const intl = (kind, options) => {
    const id = `${kind}|${locale}|${JSON.stringify(options || {})}`
    if (!made.has(id)) made.set(id, new Intl[kind](locale, options))
    return made.get(id)
  }
  const toDate = value => {
    if (value instanceof Date) return value
    if (value === null || value === undefined || value === '') return new Date(NaN)
    return new Date(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value)
  }
  const valid = d => d instanceof Date && !Number.isNaN(d.getTime())
  // Calendar days in the viewer's own time zone, counted the same across a change of summer time.
  const dayNumber = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000
  const nowOf = options => toDate(options && options.now !== undefined ? options.now : Date.now())
  const capital = text => text ? text.charAt(0).toLocaleUpperCase(locale) + text.slice(1) : text
  const relative = (amount, unit) => intl('RelativeTimeFormat', { numeric: 'auto' }).format(amount, unit)

  const fmt = {
    /** A number with the language's digits and grouping. */
    number: (value, options) => intl('NumberFormat', options).format(Number(value)),
    /** 0.42 → 42% */
    percent: (ratio, options) => intl('NumberFormat', { style: 'percent', maximumFractionDigits: 0, ...options }).format(Number(ratio)),
    /** A file size: KB below a megabyte (at least 1), then MB and GB with one decimal. Units are the same in every language. */
    bytes: value => {
      const n = Math.max(0, Number(value) || 0)
      if (n >= 1073741824) return `${fmt.number(n / 1073741824, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`
      if (n >= 1048576) return `${fmt.number(n / 1048576, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`
      return `${fmt.number(Math.max(1, Math.round(n / 1024)), { useGrouping: false })} KB`
    },
    /** Month and day (11月28日, Nov 28), with the year when it is not this year or `year: true`. */
    date: (value, options = {}) => {
      const d = toDate(value)
      if (!valid(d)) return ''
      const withYear = options.year ?? d.getFullYear() !== nowOf(options).getFullYear()
      return intl('DateTimeFormat', withYear ? { year: 'numeric', month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric' }).format(d)
    },
    /** Month and year (2025年11月, Nov 2025). */
    month: value => {
      const d = toDate(value)
      return valid(d) ? intl('DateTimeFormat', { year: 'numeric', month: 'short' }).format(d) : ''
    },
    /** The time of day (09:05, 9:05 AM). */
    time: value => {
      const d = toDate(value)
      return valid(d) ? intl('DateTimeFormat', { timeStyle: 'short' }).format(d) : ''
    },
    /** Date and time (11月28日 09:05, Nov 28, 9:05 AM). */
    dateTime: (value, options = {}) => {
      const d = toDate(value)
      if (!valid(d)) return ''
      const date = fmt.date(d, options), time = fmt.time(d)
      return say('common.time.dateTime', { date, time }, `${date} ${time}`)
    },
    /** When something happened, as a list shows it: the time today, otherwise the date and time (`dateOnly`: the date). */
    stamp: (value, options = {}) => {
      const d = toDate(value)
      if (!valid(d)) return ''
      if (dayNumber(d) === dayNumber(nowOf(options))) return fmt.time(d)
      return options.dateOnly ? fmt.date(d, options) : fmt.dateTime(d, options)
    },
    /** 今天 / 明天 / 昨天 (today, tomorrow, yesterday), otherwise the date. */
    day: (value, options = {}) => {
      const d = toDate(value)
      if (!valid(d)) return ''
      const days = dayNumber(d) - dayNumber(nowOf(options))
      return Math.abs(days) <= 1 ? relative(days, 'day') : fmt.date(d, options)
    },
    /** A time as people say it: 今天 18:00, Tomorrow 9:30 AM, otherwise date and time. */
    dayTime: (value, options = {}) => {
      const d = toDate(value)
      if (!valid(d)) return ''
      const days = dayNumber(d) - dayNumber(nowOf(options))
      if (Math.abs(days) > 1) return fmt.dateTime(d, options)
      const day = capital(relative(days, 'day')), time = fmt.time(d)
      return say('common.time.dayTime', { day, time }, `${day} ${time}`)
    },
    /** How long ago: 刚刚 (just now), N 分钟前, N 小时前, 昨天, N 天前, then the date. A time in the future reads as just now. */
    ago: (value, options = {}) => {
      const d = toDate(value)
      if (!valid(d)) return ''
      const minutes = Math.floor(Math.max(0, nowOf(options).getTime() - d.getTime()) / 60000)
      if (minutes < 1) return say('common.time.justNow', undefined, relative(0, 'second'))
      if (minutes < 60) return relative(-minutes, 'minute')
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return relative(-hours, 'hour')
      const days = Math.floor(hours / 24)
      return days < 30 ? relative(-days, 'day') : fmt.date(d, options)
    },
    /** Intl.RelativeTimeFormat as it is: relative(-3, 'day'). */
    relative: (amount, unit, options) => intl('RelativeTimeFormat', { numeric: 'auto', ...options }).format(Number(amount), unit),
    /** A list in the language's own way: 甲、乙和丙 / A, B, and C (`type: 'disjunction'` for or, `'unit'` for a plain list). */
    list: (items, options) => intl('ListFormat', { type: 'conjunction', ...options }).format([...(items || [])].map(String)),
    /** For sorting names the way the language reads them; numbers inside names compare as numbers (报告_5 before 报告_50). */
    compare: (a, b) => intl('Collator', { numeric: true }).compare(String(a ?? ''), String(b ?? '')),
  }

  const ATTRIBUTES = POTLUCK_I18N_ATTRIBUTES
  const SELECTOR = ['[data-i18n]', ...ATTRIBUTES.map(name => `[data-i18n-${name}]`)].join(',')
  const paramsOf = node => {
    const raw = node.getAttribute('data-i18n-params')
    if (!raw) return undefined
    try { return JSON.parse(raw) } catch { return undefined }
  }
  /** Fills every marked node under `root` (and `root` itself): `data-i18n` the text, `data-i18n-title` and the like their attribute. */
  const apply = (root = doc) => {
    if (!root || typeof root.querySelectorAll !== 'function') return
    const nodes = [...(root.nodeType === 1 && root.matches(SELECTOR) ? [root] : []), ...root.querySelectorAll(SELECTOR)]
    for (const node of nodes) {
      const params = paramsOf(node)
      const key = node.getAttribute('data-i18n')
      if (key) node.textContent = t(key, params)
      for (const name of ATTRIBUTES) {
        const attributeKey = node.getAttribute(`data-i18n-${name}`)
        if (attributeKey) node.setAttribute(name, t(attributeKey, params))
      }
    }
  }
  /** Shows the page in another language. Answers whether the language changed. */
  const setLocale = (next, options = {}) => {
    if (POTLUCK_LOCALE_SETTINGS.includes(options.setting)) setting = options.setting
    const value = potluckLocale(next)
    if (!value || value === locale) return false
    locale = value
    if (doc && doc.documentElement) doc.documentElement.setAttribute('lang', locale)
    apply(doc)
    for (const listener of [...listeners]) {
      try { listener(locale) } catch (error) { setTimeout(() => { throw error }) }
    }
    return true
  }
  const onChange = listener => { listeners.add(listener); return () => listeners.delete(listener) }
  /** What a setting comes to here: the language itself, or for `auto` the browser's first language Potluck has. */
  const resolve = value => potluckLocale(value)
    || potluckNegotiate(typeof navigator === 'undefined' ? [] : navigator.languages?.length ? [...navigator.languages] : [navigator.language])
    || POTLUCK_DEFAULT_LOCALE

  return {
    get locale() { return locale },
    get setting() { return setting },
    locales: POTLUCK_LOCALES,
    t, tl, has, fmt, apply, setLocale, onChange, resolve,
  }
}
