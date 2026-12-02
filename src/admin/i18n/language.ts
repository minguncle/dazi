/**
 * The person's language and the server (docs/i18n.md, "The language endpoints"). The page starts in the language the
 * server sent it in; once it knows who is signed in it follows `GET /api/auth/preferences` (`resolved`: the account's
 * own choice, else this browser's cookie, else its languages), and a choice made on the 中 / EN switch changes the
 * page at once and is kept with `PUT /api/auth/preferences` (in the account when signed in, in the cookie otherwise).
 */
import { readLanguagePreference, saveLanguagePreference } from '@/auth/session'
import { setLocale, type Locale } from './index'

let choices = 0
let saving: Promise<unknown> = Promise.resolve()

/** The person picks a language on the page. Answers whether it was kept; the page has changed either way. */
export function chooseLanguage(next: Locale): Promise<boolean> {
  choices += 1
  setLocale(next)
  const kept = saveLanguagePreference(next).then(() => true, () => false)
  saving = kept
  return kept
}

/**
 * Takes the language the server says this person reads, unless they pick one on the page while it is asked. A choice
 * still being saved is waited for first, so the answer cannot be the setting it replaces.
 */
export async function followServerLanguage(): Promise<void> {
  let pending: Promise<unknown>
  do { pending = saving; await pending } while (pending !== saving)
  const asked = choices
  try {
    const { resolved } = await readLanguagePreference()
    if (asked === choices) setLocale(resolved)
  } catch { /* the page stays in the language it shows */ }
}
