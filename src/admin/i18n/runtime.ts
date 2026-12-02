/**
 * The language rules and the formatting the server and the other two pages run (server/i18n/runtime.mjs), for the
 * management page. That file is plain JavaScript without imports, written for exactly this: Vite bundles it as it is,
 * so dates, numbers and plurals read the same here as on the home page and in the panel. Its types are declared beside
 * it, in server/i18n/runtime.d.mts.
 */
export {
  POTLUCK_LOCALES,
  POTLUCK_DEFAULT_LOCALE,
  potluckLocale,
  potluckNegotiate,
  potluckPlural,
  createPotluckI18n,
} from '../../../server/i18n/runtime.mjs'
export type { DateInput, DateOptions, Messages, PotluckFormat, PotluckLocale, PotluckRuntime } from '../../../server/i18n/runtime.mjs'
