/**
 * The management page's languages (docs/i18n.md, "The management page").
 *
 * vue-i18n (composition mode) holds the language and the dictionaries, src/admin/i18n/locales/<locale>/<area>.json,
 * read the way the server and the other pages read theirs: flat dotted keys, `{name}` placeholders filled as written,
 * and plurals as `key.one` / `key.other`, picked by a number `params.count`. Each value is handed to vue-i18n as a
 * message function (messageFunction below), so vue-i18n's own message syntax never applies: `@`, `|` and braces in a
 * value are plain text. Pages, composables and plain modules all use `t` from here: it reads the reactive language,
 * so whatever draws with it is drawn again when the language changes, and it needs no plugin in a test. `fmt` is the
 * shared runtime's formatting (server/i18n/runtime.mjs), in the same language.
 */
import { computed } from 'vue'
import { createI18n, type MessageFunction, type MessageResolver } from 'vue-i18n'
import elementZhCn from 'element-plus/es/locale/lang/zh-cn'
import elementEn from 'element-plus/es/locale/lang/en'
import { createPotluckI18n, potluckLocale, potluckNegotiate, potluckPlural, POTLUCK_DEFAULT_LOCALE, POTLUCK_LOCALES, type Messages, type PotluckFormat, type PotluckLocale } from './runtime'

export type Locale = PotluckLocale
export type Params = Record<string, string | number | null | undefined>
export const LOCALES = POTLUCK_LOCALES
export const DEFAULT_LOCALE = POTLUCK_DEFAULT_LOCALE

/** Every dictionary file, read once: a new file in locales/<locale>/ needs no registration. Nested objects read as dotted keys. */
function loadMessages(): Messages {
  const files = import.meta.glob<Record<string, unknown>>('./locales/*/*.json', { eager: true, import: 'default' })
  const out: Messages = { 'zh-CN': {}, en: {} }
  const flatten = (value: Record<string, unknown>, path: string, into: Record<string, string>) => {
    for (const [key, inner] of Object.entries(value)) {
      const name = path ? `${path}.${key}` : key
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) flatten(inner as Record<string, unknown>, name, into)
      else if (typeof inner === 'string') into[name] = inner
    }
  }
  for (const [file, dictionary] of Object.entries(files)) {
    const locale = potluckLocale(file.split('/').at(-2))
    if (locale) flatten(dictionary, '', out[locale])
  }
  return out
}
export const messages = loadMessages()

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g
/** `{name}` filled from `values`; a placeholder without a value stays as written, as on the server and in the pages. */
export function fill(text: string, values?: Record<string, unknown> | null) {
  if (!values) return text
  return text.replace(PLACEHOLDER, (whole, name: string) => Object.prototype.hasOwnProperty.call(values, name) && values[name] !== undefined && values[name] !== null ? String(values[name]) : whole)
}
/**
 * A value as vue-i18n is given it: a message function that fills `{name}` from the named values. vue-i18n compiles
 * nothing then, so a value is plain text (no linked messages, no pipes for plurals, no literal-brace syntax).
 */
export function messageFunction(text: string): MessageFunction {
  return ((ctx: { values?: Record<string, unknown> }) => fill(text, ctx.values)) as unknown as MessageFunction
}
const compiled = Object.fromEntries(Object.entries(messages).map(([lang, dictionary]) => [lang, Object.fromEntries(Object.entries(dictionary).map(([key, text]) => [key, messageFunction(text)]))]))
// Keys are flat: 'users.col.name' is one key, never a path into nested objects.
const messageResolver: MessageResolver = (dictionary, path) => {
  const own = dictionary && typeof dictionary === 'object' && Object.prototype.hasOwnProperty.call(dictionary, path)
  return own ? (dictionary as Record<string, MessageFunction>)[path] ?? null : null
}

/**
 * The language the page starts in: what the server sent it in (`<html lang>`, which follows the person's own choice,
 * the browser's cookie and its languages: server/admin-page.mjs), else the browser's, else English.
 */
function initialLocale(): Locale {
  const fromPage = typeof document === 'undefined' ? null : potluckLocale(document.documentElement.getAttribute('lang'))
  if (fromPage) return fromPage
  const browser = typeof navigator === 'undefined' ? null : potluckNegotiate(navigator.languages?.length ? [...navigator.languages] : [navigator.language])
  return browser ?? DEFAULT_LOCALE
}
const initial = initialLocale()

export const i18n = createI18n({
  legacy: false,
  // No $t in templates: it would not pick the dictionaries' plurals. Templates use t from here.
  globalInjection: false,
  locale: initial,
  fallbackLocale: DEFAULT_LOCALE,
  messages: compiled,
  messageResolver,
})
const composer = i18n.global

/** The language shown now ('zh-CN' or 'en'); reactive. */
export const locale = computed(() => (potluckLocale(composer.locale.value) ?? DEFAULT_LOCALE) as Locale)

/**
 * The words of `key` in the language shown, with `{name}` placeholders filled from `params`. A number `params.count`
 * picks `key.one` / `key.other` where the key has them. A key missing in Chinese is taken from English; a key nobody
 * has comes back as the key itself.
 */
export function t(key: string, params?: Params): string {
  if (params && typeof params.count === 'number') {
    const form = `${key}.${potluckPlural(locale.value, params.count)}`
    if (composer.te(form)) return composer.t(form, params)
    if (composer.te(`${key}.other`)) return composer.t(`${key}.other`, params)
  }
  return params ? composer.t(key, params) : composer.t(key)
}

// The shared runtime does the formatting; it is kept in the page's language by setLocale.
const runtime = createPotluckI18n({ locale: initial, messages }, { document: null })
/**
 * Dates, times, numbers, lists and sorting in the language shown (docs/i18n.md, "Formatting"). Each helper reads the
 * reactive language first, so a template that only formats is drawn again on a switch too.
 */
export const fmt: PotluckFormat = Object.fromEntries(Object.entries(runtime.fmt).map(([name, helper]) => [name, (...args: unknown[]) => {
  void locale.value
  return (helper as (...inner: unknown[]) => unknown)(...args)
}])) as unknown as PotluckFormat

/** Element Plus's own words (empty tables, pickers, dialogs) in the same language, for ElConfigProvider. */
const ELEMENT_LOCALES = { 'zh-CN': elementZhCn, en: elementEn }
export const elementLocale = computed(() => ELEMENT_LOCALES[locale.value])
/**
 * What main.ts installs Element Plus with. The getter keeps the global setting on the page's language too, which is
 * what the boxes Element Plus draws outside the page's tree (ElMessageBox, ElMessage) take their words from.
 */
export const elementPlusConfig = { get locale() { return ELEMENT_LOCALES[locale.value] } }

/** `<html lang>`, the title and the description, in the language shown. */
function syncDocument() {
  if (typeof document === 'undefined') return
  document.documentElement.setAttribute('lang', locale.value)
  document.title = t('common.page.title')
  document.querySelector('meta[name="description"]')?.setAttribute('content', t('common.page.description'))
}

/**
 * Shows the page in `next` ('zh-CN' or 'en'; any spelling of them). Everything drawn with `t` and `fmt` follows
 * without a reload, Element Plus too. Answers whether the language changed. Saving the choice is the switch's
 * business (language.ts); tests call this to fix the language they check.
 */
export function setLocale(next: string): boolean {
  const value = potluckLocale(next)
  if (!value) return false
  const changed = value !== locale.value
  composer.locale.value = value
  runtime.setLocale(value)
  syncDocument()
  return changed
}
syncDocument()
