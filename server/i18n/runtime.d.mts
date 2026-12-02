/**
 * The types of server/i18n/runtime.mjs, the strings and formatting the server and the three pages share
 * (docs/i18n.md). That file stays plain JavaScript (the pages run it as it is, written into their script); what
 * TypeScript needs of it is declared here, for the management page (src/admin/i18n/runtime.ts) and any other typed caller.
 */

/** A language Potluck speaks. */
export type PotluckLocale = 'zh-CN' | 'en'
/** What a person can choose: a language, or `auto` (follow the browser, or the system for a command line). */
export type PotluckLocaleSetting = 'auto' | PotluckLocale
/** The words of every language: `{ 'zh-CN': { key: text }, en: { key: text } }`. */
export type Messages = Record<PotluckLocale, Record<string, string>>
/** The parameters a key's `{name}` placeholders are filled from; a number `count` picks the plural form. */
export type Params = Record<string, unknown>
/** A date as the helpers take it: a Date, an ISO string, a timestamp (also as a string of digits); anything else is invalid. */
export type DateInput = Date | string | number | null | undefined
/** `now` is for tests; `year` shows the year even when it is this year's. */
export type DateOptions = { year?: boolean; now?: DateInput }

/** `fmt`: always the current language, passed to Intl explicitly (docs/i18n.md, "Formatting"). Invalid dates give ''. */
export interface PotluckFormat {
  number(value: number, options?: Intl.NumberFormatOptions): string
  percent(ratio: number, options?: Intl.NumberFormatOptions): string
  bytes(value: number): string
  date(value: DateInput, options?: DateOptions): string
  month(value: DateInput): string
  time(value: DateInput): string
  dateTime(value: DateInput, options?: DateOptions): string
  stamp(value: DateInput, options?: DateOptions & { dateOnly?: boolean }): string
  day(value: DateInput, options?: DateOptions): string
  dayTime(value: DateInput, options?: DateOptions): string
  ago(value: DateInput, options?: DateOptions): string
  relative(amount: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string
  list(items: Iterable<unknown>, options?: Intl.ListFormatOptions): string
  compare(a: unknown, b: unknown): number
}

/** What createPotluckI18n gives: the words and formatting of one page, in the language of the moment. */
export interface PotluckRuntime {
  readonly locale: PotluckLocale
  readonly setting: PotluckLocaleSetting
  readonly locales: readonly PotluckLocale[]
  t(key: string, params?: Params): string
  /** The same in a given language (any spelling of one; anything else is the page's). */
  tl(locale: string, key: string, params?: Params): string
  has(key: string): boolean
  fmt: PotluckFormat
  /** Fills every marked node under `root` (`data-i18n`, `data-i18n-title` and the like). */
  apply(root?: Document | Element | null): void
  /** Shows the page in another language; answers whether the language changed. A valid `setting` is taken either way. */
  setLocale(locale: string, options?: { setting?: string }): boolean
  /** Called with the new language after every change; answers a function that stops it. */
  onChange(listener: (locale: PotluckLocale) => void): () => boolean
  /** What a setting comes to here: the language itself, or for `auto` the browser's first language Potluck has. */
  resolve(setting: string): PotluckLocale
}

export const POTLUCK_LOCALES: readonly ['zh-CN', 'en']
export const POTLUCK_DEFAULT_LOCALE: 'en'
export const POTLUCK_LOCALE_SETTINGS: readonly ['auto', 'zh-CN', 'en']
/** The attributes a static node may have translated, each marked `data-i18n-<attribute>="key"`. */
export const POTLUCK_I18N_ATTRIBUTES: readonly ['title', 'aria-label', 'placeholder', 'alt', 'content']

/** zh, zh-CN, zh-Hans, zh_TW… → 'zh-CN'; en, en-US… → 'en'; anything else → null. */
export function potluckLocale(value: unknown): PotluckLocale | null
/** The first supported language of a list in order of preference (`navigator.languages`), or null. */
export function potluckNegotiate(tags: readonly unknown[] | null | undefined): PotluckLocale | null
/** The plural category of `count`: 'one' or 'other' for English, always 'other' for Chinese. */
export function potluckPlural(locale: string, count: number): Intl.LDMLPluralRule
/**
 * The words of `key` in `locale` with its placeholders filled; a key the language lacks is looked up in English, and
 * a key nobody has comes back as the key itself.
 */
export function potluckTranslate(messages: Partial<Messages> | null | undefined, locale: string, key: string, params?: Params): string
/** The runtime of one page; `document` is the page whose marked nodes it fills (none on the server). */
export function createPotluckI18n(
  data: { locale?: string; setting?: string; messages?: Partial<Messages> } | null | undefined,
  options?: { document?: Document | null },
): PotluckRuntime
